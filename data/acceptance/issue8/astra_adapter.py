#!/usr/bin/env python3
"""Loopback chat-completions endpoint for Issue 8 acceptance.

Model policy (owner instruction): use GPT-6.3-Astra ("6.3 Astra") with the
"persistent" reasoning effort and Fast service tier.  These values were resolved
from the local Codex model registry / config:

  ~/.codex/models_cache.json : slug=gpt-6.3-astra
                               supported_reasoning_levels includes "persistent"
                               service_tiers: id="priority", name="Fast"
  ~/.codex/config.toml       : model="gpt-6.3-astra", service_tier="priority"

Every model call is one signed-in `codex exec` invocation with explicit flags
(`--effort persistent --service-tier priority`), read-only sandbox, ephemeral
session, and tools disabled.  The mobile runner speaks OpenAI chat-completions
to this loopback adapter.  Audit metadata for every call is appended to
model-calls.jsonl (no prompts, screen text or credentials).

  PA_ASTRA_ADAPTER_PORT=8792 python3 -I data/acceptance/issue8/astra_adapter.py
"""
import base64
import copy
import hmac
import json
import os
import pathlib
import re
import secrets
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = pathlib.Path(__file__).resolve().parent
MODEL = 'gpt-6.3-astra'
REASONING_EFFORT = 'persistent'
SERVICE_TIER = 'priority'  # registry id for name="Fast"
SERVICE_TIER_NAME = 'Fast'
CODEX = os.environ.get('PA_CODEX_BIN') or '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
CALL_TIMEOUT = float(os.environ.get('PA_ASTRA_CALL_TIMEOUT', '54'))
DISABLE = ('shell_tool', 'unified_exec', 'apps', 'browser_use', 'computer_use', 'image_generation',
           'multi_agent', 'multi_agent_v2', 'hooks', 'plugins', 'memories', 'goals', 'sleep_tool')
SAFE_EVENT_ITEMS = {'agent_message', 'reasoning'}
PROMPT = """Generate the next assistant response in the following supplied mobile evaluation conversation.
Interpret each message according to its role. The original system messages apply to the mobile task.
The only action available to you is to return an action from the supplied mobile function definitions.
If you choose a function, provide its exact name and put its argument object in arguments_json as a JSON string. The evaluation client will execute it and supply the result in the next conversation.
Return only one next assistant turn. When there is no function call, give the assistant's answer in content and leave tool and arguments_json empty.
Only use the supplied conversation and any attached images as evidence. Never access other tools, files, apps, accounts or the network yourself.
"""
BASE_SCHEMA = {
    'type': 'object',
    'properties': {'content': {'type': 'string'}, 'tool': {'type': 'string'}, 'arguments_json': {'type': 'string'}},
    'required': ['content', 'tool', 'arguments_json'],
    'additionalProperties': False,
}
AUDIT_LOCK = threading.Lock()
CLI_VERSION = None


def json_bytes(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode()


def cli_version():
    global CLI_VERSION
    if CLI_VERSION is None:
        try:
            CLI_VERSION = subprocess.run([CODEX, '--version'], capture_output=True, text=True, timeout=8).stdout.strip()
        except Exception:
            CLI_VERSION = ''
    return CLI_VERSION


def audit(row):
    with AUDIT_LOCK, (ROOT / 'model-calls.jsonl').open('a') as f:
        f.write(json.dumps(row, ensure_ascii=False) + '\n')


def collect_images(messages, folder):
    messages = copy.deepcopy(messages)
    images = []
    for message in messages:
        if not isinstance(message.get('content'), list):
            continue
        for i, part in enumerate(message['content']):
            if part.get('type') != 'image_url':
                continue
            url = part['image_url']['url']
            match = re.fullmatch(r'data:image/(png|jpeg|webp);base64,(.+)', url, re.DOTALL)
            if not match:
                raise ValueError('unsupported_image')
            path = folder / f'frame-{len(images) + 1}.{match[1]}'
            path.write_bytes(base64.b64decode(match[2], validate=True))
            images.append(path)
            message['content'][i] = {'type': 'text', 'text': f'[attached image {len(images)}]'}
    return messages, images


def evaluate(req):
    model = req.get('model')
    if model != MODEL or req.get('stream'):
        raise ValueError('unexpected_model_or_stream')
    call_id = uuid.uuid4().hex
    started = time.monotonic()
    tools = req.get('tools', [])
    names = [x['function']['name'] for x in tools if x.get('type') == 'function']
    if len(names) != len(tools):
        raise ValueError('unexpected_tool_type')
    record = {
        'id': call_id,
        'time': time.time(),
        'requestedModel': MODEL,
        'reasoningEffort': REASONING_EFFORT,
        'serviceTier': {'id': SERVICE_TIER, 'name': SERVICE_TIER_NAME},
        'transport': 'official_codex_cli',
        'codexCli': cli_version(),
        'functionCount': len(names),
        'imageCount': 0,
    }
    try:
        if not pathlib.Path(CODEX).is_file():
            raise RuntimeError('codex_binary_missing')
        with tempfile.TemporaryDirectory(prefix='pa-issue8-astra-') as temp:
            folder = pathlib.Path(temp)
            messages, images = collect_images(req['messages'], folder)
            record['imageCount'] = len(images)
            schema = copy.deepcopy(BASE_SCHEMA)
            schema['properties']['tool']['enum'] = ['', *names]
            schema_path = folder / 'schema.json'
            schema_path.write_bytes(json_bytes(schema))
            prompt = PROMPT + json_bytes({
                'functions': tools,
                'tool_choice': req.get('tool_choice', 'auto'),
                'messages': messages,
            }).decode()
            cmd = [
                CODEX, '-a', 'never', 'exec',
                '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check',
                '-C', str(folder), '-s', 'read-only',
                '-m', MODEL,
                '--effort', REASONING_EFFORT,
                '--service-tier', SERVICE_TIER,
                '-c', 'approval_policy="never"',
                '-c', 'web_search="disabled"',
                '-c', 'project_doc_max_bytes=0',
                '-c', 'suppress_unstable_features_warning=true',
                '--enable', 'skip_host_skill_discovery',
                '--json', '--output-schema', str(schema_path),
            ]
            for flag in DISABLE:
                cmd.extend(['--disable', flag])
            for path in images:
                cmd.extend(['-i', str(path)])
            cmd.append('-')
            env = {k: v for k, v in os.environ.items()
                   if k in ('PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'LC_ALL',
                            'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'no_proxy')}
            proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    cwd=temp, start_new_session=True, env=env)
            try:
                stdout, stderr = proc.communicate(prompt.encode(), timeout=CALL_TIMEOUT)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.communicate()
                raise RuntimeError('cli_timeout')
            events = []
            for line in stdout.splitlines():
                try:
                    events.append(json.loads(line))
                except ValueError:
                    pass
            non_mobile = [e for e in events if e.get('type') in ('item.started', 'item.completed')
                          and e.get('item', {}).get('type') not in SAFE_EVENT_ITEMS]
            record['nonMobileToolItems'] = len(non_mobile)
            if non_mobile:
                raise RuntimeError('unexpected_cli_item')
            if any(e.get('type') in ('model.rerouted', 'model/rerouted') for e in events):
                raise RuntimeError('rerouted_model')
            responses = [e['item']['text'] for e in events
                         if e.get('type') == 'item.completed' and e.get('item', {}).get('type') == 'agent_message']
            if proc.returncode or not responses or not any(e.get('type') == 'turn.completed' for e in events):
                diag = (stdout[-3000:] + stderr[-2000:]).lower()
                kind = next((w for w in ('usage_limit', 'usage limit', 'rate_limit', 'rate limit', 'unauthorized',
                                         'connection', 'invalid_request', 'invalid_request_error', '429', 'quota',
                                         'forbidden', 'unauthenticated', 'reconnecting', 'request timed out')
                             if w.encode() in diag), 'cli_failed')
                raise RuntimeError(kind.replace(' ', '_'))
            usage = next((e.get('usage', {}) for e in events if e.get('type') == 'turn.completed'), {})
            record['usage'] = {k: v for k, v in usage.items() if type(v) is int}
            result = json.loads(responses[-1])
            action = result['tool']
            message = {'role': 'assistant', 'content': result['content'] or None}
            if action:
                arguments = json.loads(result['arguments_json'])
                if action not in names or not isinstance(arguments, dict):
                    raise RuntimeError('invalid_action')
                message['tool_calls'] = [{
                    'type': 'function', 'id': 'call_' + call_id,
                    'function': {'name': action, 'arguments': json.dumps(arguments, ensure_ascii=False)},
                }]
            record['action'] = action or None
            record['ok'] = True
            return {
                'id': 'chatcmpl-' + call_id,
                'object': 'chat.completion',
                'created': int(time.time()),
                'model': MODEL,
                'choices': [{'index': 0, 'message': message, 'finish_reason': 'tool_calls' if action else 'stop'}],
                'usage': {
                    'prompt_tokens': usage.get('input_tokens', 0),
                    'completion_tokens': usage.get('output_tokens', 0),
                    'total_tokens': usage.get('input_tokens', 0) + usage.get('output_tokens', 0),
                    'prompt_tokens_details': {'cached_tokens': usage.get('cached_input_tokens', 0)},
                },
            }
    except (RuntimeError, ValueError, KeyError, OSError, TypeError) as exc:
        record['error'] = str(exc) if type(exc) is RuntimeError else type(exc).__name__
        raise
    finally:
        record['elapsedSec'] = round(time.monotonic() - started, 2)
        audit(record)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def write_json(self, code, obj):
        payload = json_bytes(obj)
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(payload)))
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path == '/health':
            return self.write_json(200, {
                'ok': True, 'model': MODEL, 'reasoningEffort': REASONING_EFFORT,
                'serviceTier': {'id': SERVICE_TIER, 'name': SERVICE_TIER_NAME},
                'codexCli': cli_version(),
            })
        self.write_json(404, {'error': {'message': 'not found'}})

    def do_POST(self):
        if self.path not in ('/v1/chat/completions', '/chat/completions'):
            return self.write_json(404, {'error': {'message': 'unknown path'}})
        if not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + self.server.key):
            return self.write_json(401, {'error': {'message': 'unauthorized'}})
        try:
            size = int(self.headers.get('Content-Length', 0))
            if not 0 < size <= 24_000_000:
                raise ValueError('body_size')
            return self.write_json(200, evaluate(json.loads(self.rfile.read(size))))
        except (RuntimeError, ValueError, KeyError, OSError, TypeError) as exc:
            limited = type(exc) is RuntimeError and str(exc) in ('usage_limit', 'rate_limit', '429', 'quota')
            return self.write_json(429 if limited else 502, {
                'error': {'message': str(exc) if type(exc) is RuntimeError else 'invalid_transport_request',
                          'type': 'adapter_error'},
            })


if __name__ == '__main__':
    os.umask(0o077)
    ROOT.mkdir(parents=True, exist_ok=True)
    srv = ThreadingHTTPServer(('127.0.0.1', int(os.environ.get('PA_ASTRA_ADAPTER_PORT', '8792'))), Handler)
    key_path = ROOT / 'adapter.key'
    if key_path.is_file() and re.fullmatch(r'[A-Za-z0-9_-]{32,128}', key_path.read_text().strip()):
        srv.key = key_path.read_text().strip()
    else:
        srv.key = secrets.token_urlsafe(32)
        key_path.write_text(srv.key)
    (ROOT / 'adapter-port').write_text(str(srv.server_port))
    (ROOT / 'adapter.log').open('a').write(
        f'Listening on 127.0.0.1:{srv.server_port} model={MODEL} effort={REASONING_EFFORT} '
        f'service_tier={SERVICE_TIER}({SERVICE_TIER_NAME}) cli={cli_version()}\n'
    )
    print(f'Listening on 127.0.0.1:{srv.server_port} model={MODEL} effort={REASONING_EFFORT} '
          f'service_tier={SERVICE_TIER}({SERVICE_TIER_NAME})', flush=True)
    srv.serve_forever()
