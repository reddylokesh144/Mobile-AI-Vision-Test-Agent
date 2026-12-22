#!/usr/bin/env python3
# Android helper for the agent. Runs as one long-lived process per run, so the uiautomator2 connection is made once.
# The Node driver (android-device.ts) sends one JSON request per line on stdin and reads one JSON reply per line:
#   {"id": 1, "cmd": "type", "text": "..."}    sets the focused field's text exactly
#   {"id": 2, "cmd": "dump"}                   returns the screen's accessibility tree as uiautomator XML
# Replies: {"id": 1, "ok": true} or {"id": 2, "ok": true, "xml": "..."} or {"id": n, "ok": false, "error": "..."}
# The helper exits when stdin closes. Usage: android-helper.py serve <serial-or-empty>
import json
import sys

import uiautomator2 as u2


def run_request(d, req, serial):
    try:
        if req.get('cmd') == 'type':
            d.send_keys(req.get('text', ''), clear=True)
            return {'ok': True}
        if req.get('cmd') == 'dump':
            return {'ok': True, 'xml': d.dump_hierarchy(compressed=False)}
        if req.get('cmd') == 'press_label':
            # Clicks the element whose text or content description is this label. Fails if none is on screen,
            # so the driver falls back to a coordinate tap.
            label = req.get('label', '')
            for sel in (d(text=label), d(description=label)):
                if sel.exists(timeout=1):
                    sel.click()
                    return {'ok': True}
            return {'ok': False, 'error': f'no element labelled {label!r}'}
        if req.get('cmd') == 'pinch':
            # Two fingers, centred on (x, y) in pixels: they start `near` px apart from the centre and end `far` px apart
            # (pinch out, zoom in) or the reverse (pinch in, zoom out). The gesture is sent to the app in front.
            x, y = int(req['x']), int(req['y'])
            near, far = int(req['near']), int(req['far'])
            pkg = d.app_current().get('package', '')
            if not pkg:
                return {'ok': False, 'error': 'no app in front to pinch'}
            start, end = (near, far) if req.get('direction') == 'out' else (far, near)
            ok = d(packageName=pkg).gesture((x - start, y), (x + start, y), (x - end, y), (x + end, y), steps=40)
            return {'ok': bool(ok) if ok is not None else True}
        if req.get('cmd') == 'focused_text':
            info = d(focused=True).info
            return {'ok': True, 'text': info.get('text') or '', 'password': bool(info.get('password'))}
        return {'ok': False, 'error': f"unknown command: {req.get('cmd')}"}
    except Exception as err:
        return {'ok': False, 'error': str(err), 'retry': True}


def main() -> int:
    if len(sys.argv) < 3 or sys.argv[1] != 'serve':
        print('usage: android-helper.py serve <serial-or-empty>', file=sys.stderr)
        return 64
    serial = sys.argv[2]
    # Keep the real stdout for replies. Anything the library prints goes to stderr instead.
    proto = sys.stdout
    sys.stdout = sys.stderr
    try:
        d = u2.connect(serial) if serial else u2.connect()
    except Exception as err:  # the Node side reports this and falls back to adb
        proto.write(json.dumps({'id': 0, 'ok': False, 'error': f'connect failed: {err}'}) + '\n')
        proto.flush()
        return 1
    proto.write(json.dumps({'id': 0, 'ok': True}) + '\n')
    proto.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get('id')
        reply = run_request(d, req, serial)
        if not reply['ok'] and reply.get('retry'):
            # The connection to the device server can drop between requests. Reconnect once and try again.
            try:
                d = u2.connect(serial) if serial else u2.connect()
                reply = run_request(d, req, serial)
            except Exception as err:
                reply = {'ok': False, 'error': f'reconnect failed: {err}'}
        reply.pop('retry', None)
        reply['id'] = rid
        proto.write(json.dumps(reply) + '\n')
        proto.flush()
    return 0


if __name__ == '__main__':
    sys.exit(main())
