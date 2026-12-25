"""Local macOS Apple Vision OCR runner with SHA-256 compiled binary caching and structured errors.

Images stay strictly on this Mac host. No screen pixels leave the machine.
"""
import asyncio
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import sys
import tempfile
import uuid
import weakref

DEFAULT_SCRIPT = Path(__file__).with_name('nearby_ocr.swift')
DEFAULT_SWIFT = '/usr/bin/swift'
DEFAULT_SWIFTC = '/usr/bin/swiftc'
DEFAULT_OCR_TIMEOUT = 15.0
DEFAULT_COMPILE_TIMEOUT = 30.0

_COMPILE_LOCKS: 'weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]]' = (
    weakref.WeakKeyDictionary()
)


@dataclass(frozen=True)
class OcrResult:
    """Explicit OCR outcome separating empty-text success from execution/parse failures."""
    ok: bool
    rows: list[dict]
    error: str | None = None
    backend: str = ''


class OcrError(OSError):
    """Structured local OCR error. Subclasses OSError for backward compatibility."""
    def __init__(self, reason: str):
        self.reason = reason
        super().__init__(reason)


def _compile_lock(key: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    bucket = _COMPILE_LOCKS.setdefault(loop, {})
    lock = bucket.get(key)
    if lock is None:
        lock = asyncio.Lock()
        bucket[key] = lock
    return lock


def default_cache_dir() -> Path:
    override = (os.environ.get('PA_OCR_CACHE_DIR') or '').strip()
    if override:
        return Path(override)
    return Path.home() / '.cache' / 'personal-agent' / 'mobile-ocr'


def source_digest(script_path: Path) -> str:
    return hashlib.sha256(Path(script_path).read_bytes()).hexdigest()


def cached_binary_path(script_path: Path, cache_dir: Path | None = None) -> Path:
    base = Path(cache_dir) if cache_dir is not None else default_cache_dir()
    digest = source_digest(script_path)[:24]
    arch = platform.machine() or 'unknown'
    return base / f'nearby-ocr-{digest}-{arch}'


def _executable(binary: str) -> str | None:
    if not binary:
        return None
    resolved = binary if os.path.isabs(binary) else shutil.which(binary)
    if resolved and os.path.isfile(resolved) and os.access(resolved, os.X_OK):
        return resolved
    return None


def _is_usable_binary(path: Path) -> bool:
    try:
        return path.is_file() and os.access(path, os.X_OK)
    except OSError:
        return False


async def ensure_compiled_binary(
    script_path: Path = DEFAULT_SCRIPT,
    *,
    cache_dir: Path | None = None,
    swiftc: str = DEFAULT_SWIFTC,
    compile_timeout: float = DEFAULT_COMPILE_TIMEOUT,
) -> Path | None:
    """Compile the Vision Swift helper once per source SHA-256 with atomic replacement.

    Returns the cached executable path, or None if swiftc/cache is unavailable so the
    caller can safely fall back to the `swift` interpreter.
    """
    script = Path(script_path)
    if not script.is_file():
        return None
    base_dir = Path(cache_dir) if cache_dir is not None else default_cache_dir()
    try:
        bin_path = cached_binary_path(script, base_dir)
    except OSError:
        return None
    if _is_usable_binary(bin_path):
        return bin_path

    compiler = _executable(swiftc)
    if not compiler:
        return None

    lock = _compile_lock(str(bin_path))
    async with lock:
        if _is_usable_binary(bin_path):
            return bin_path
        target_dir = bin_path.parent
        try:
            target_dir.mkdir(parents=True, exist_ok=True)
        except OSError:
            if cache_dir is not None:
                return None
            fallback_dir = Path(tempfile.gettempdir()) / f'personal-agent-ocr-{os.getuid()}'
            try:
                fallback_dir.mkdir(parents=True, exist_ok=True)
                bin_path = cached_binary_path(script, fallback_dir)
                if _is_usable_binary(bin_path):
                    return bin_path
                target_dir = fallback_dir
            except OSError:
                return None

        tmp_bin = target_dir / f'.{bin_path.name}.{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp'
        proc = None
        try:
            proc = await asyncio.create_subprocess_exec(
                compiler,
                '-O',
                str(script),
                '-o',
                str(tmp_bin),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
            )
            await asyncio.wait_for(proc.communicate(), compile_timeout)
            if proc.returncode != 0 or not tmp_bin.is_file():
                tmp_bin.unlink(missing_ok=True)
                return None
            os.chmod(tmp_bin, 0o700)
            os.replace(tmp_bin, bin_path)
            return bin_path
        except TimeoutError:
            if proc is not None and proc.returncode is None:
                proc.kill()
                await proc.wait()
            tmp_bin.unlink(missing_ok=True)
            return None
        except asyncio.CancelledError:
            if proc is not None and proc.returncode is None:
                proc.kill()
                await proc.wait()
            tmp_bin.unlink(missing_ok=True)
            raise
        except OSError:
            tmp_bin.unlink(missing_ok=True)
            return None


async def _run_ocr_process(cmd: list[str], timeout: float, backend: str) -> OcrResult:
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
    except OSError:
        return OcrResult(ok=False, rows=[], error='spawn_failed', backend=backend)

    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except TimeoutError:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()
        return OcrResult(ok=False, rows=[], error='timeout', backend=backend)
    except asyncio.CancelledError:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()
        raise

    if proc.returncode != 0:
        return OcrResult(ok=False, rows=[], error=f'exit_code:{proc.returncode}', backend=backend)
    if not out or not out.strip():
        return OcrResult(ok=False, rows=[], error='empty_output', backend=backend)
    try:
        data = json.loads(out)
    except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
        return OcrResult(ok=False, rows=[], error='invalid_json', backend=backend)
    if not isinstance(data, list):
        return OcrResult(ok=False, rows=[], error='invalid_payload', backend=backend)
    return OcrResult(ok=True, rows=data, error=None, backend=backend)


async def recognize_result(
    path,
    *,
    timeout: float = DEFAULT_OCR_TIMEOUT,
    script_path: Path = DEFAULT_SCRIPT,
    cache_dir: Path | None = None,
    swift: str = DEFAULT_SWIFT,
    swiftc: str = DEFAULT_SWIFTC,
    compile_timeout: float = DEFAULT_COMPILE_TIMEOUT,
) -> OcrResult:
    """Run local Apple Vision OCR and return an explicit OcrResult.

    Never transmits screenshots off-host. Distinguishes valid empty recognition
    (`ok=True, rows=[]`) from platform, spawn, timeout, exit-code, or JSON errors.
    """
    if sys.platform != 'darwin':
        return OcrResult(ok=False, rows=[], error='unsupported_platform')
    script = Path(script_path)
    if not script.is_file():
        return OcrResult(ok=False, rows=[], error='script_missing')

    compiled = await ensure_compiled_binary(
        script,
        cache_dir=cache_dir,
        swiftc=swiftc,
        compile_timeout=compile_timeout,
    )
    if compiled is not None:
        result = await _run_ocr_process([str(compiled), str(path)], timeout, 'compiled')
        if result.ok or result.error != 'spawn_failed':
            return result
        # A corrupted/non-executable cached binary falls back cleanly to swift.
        try:
            compiled.unlink(missing_ok=True)
        except OSError:
            pass

    return await _run_ocr_process([swift, str(script), str(path)], timeout, 'swift')


async def recognize(path, *, timeout: float = DEFAULT_OCR_TIMEOUT) -> list[dict]:
    """Read-only compatibility wrapper returning recognized rows (empty list on failure)."""
    res = await recognize_result(path, timeout=timeout)
    return res.rows
