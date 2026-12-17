"""A bounded, local progress check at model-turn boundaries, never on retries."""
from collections import deque
import hashlib
import re


MOVES = {'click', 'tap_point', 'tap_text', 'switch_app', 'swipe', 'type'}


class PreviewBudget:
    def __init__(self, packages):
        self.packages = set(packages)
        self.visited = set()
        self.pages = set()
        self.recent = deque(maxlen=8)
        self.limit = 35
        self.turns = 0
        self.action = None
        self.decisions = []
        self.exhausted = False

    def tool(self, name, result):
        if name not in MOVES:
            return
        ok = result[0] if isinstance(result, tuple) and result else getattr(result, 'success', False)
        self.action = name if ok is True else None

    def before_model(self, ui):
        # The worker calls this once per FastAgent turn, outside HTTP retry logic.
        app = ui.phone_state.get('packageName') if ui else None
        fresh = False
        if app in self.packages:
            self.visited.add(app)
            # Do not retain page text; ignore clocks, changing counters and coordinates.
            text = re.sub(r'[\d\s\W_]+', '', ui.formatted_text or '')
            key = (app, ui.phone_state.get('activityName'), hashlib.sha256(text.encode()).digest())
            fresh = bool(text) and key not in self.pages
            self.pages.add(key)
        moved = fresh and self.action in MOVES
        self.recent.append(self.action if moved else None)
        self.action = None
        if self.turns >= self.limit:
            progress = [a for a in self.recent if a]
            grant = self.limit < 70 and self.has_progress(app)
            self.decisions.append(dict(at=self.limit, apps=len(self.visited), newPages=len(progress), extended=grant))
            if not grant:
                self.exhausted = True
                return False
            self.limit = min(70, self.limit + 15)
        self.turns += 1
        return True

    def has_progress(self, app):
        progress = [a for a in self.recent if a]
        return (app in self.packages and len(self.visited) >= 2
                and len(progress) >= 2 and any(a != 'swipe' for a in progress)
                and any(list(self.recent)[-3:]))
