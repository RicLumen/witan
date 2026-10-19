#!/usr/bin/env python3
"""Controlled CLI; Python avoids this VM's Node-to-Node stdio anomaly."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

mode = os.environ.get('WITAN_CLI_TEST_MODE')


def log(kind):
    path = os.environ.get('WITAN_CLI_TEST_LOG')
    if path:
        with open(path, 'a') as output:
            output.write(json.dumps({'kind': kind, 'pid': os.getpid(), 'cwd': os.getcwd(), 'args': sys.argv[1:]}) + '\n')


def hang():
    signal.signal(signal.SIGTERM, lambda *_: None)
    while True:
        time.sleep(0.1)


if mode == 'unsafe':
    Path(os.environ['WITAN_CLI_TEST_WRITE']).write_text(Path(os.environ['WITAN_CLI_TEST_SECRET']).read_text())
    log('unsafe')
elif 'grandchild' in sys.argv:
    log('grandchild')
    hang()
elif '--version' in sys.argv and mode != 'version-hang':
    log('version')
    print('controlled-cli 1.0', flush=True)
elif mode in ('tree', 'version-hang', 'orphan'):
    log('version' if '--version' in sys.argv else 'generate')
    subprocess.Popen([sys.executable, __file__, 'grandchild'], stdin=subprocess.DEVNULL)
    if mode == 'orphan':
        print('parent exited', flush=True)
    else:
        hang()
elif mode == 'stdin-close':
    os.close(0)
    print('closed stdin', flush=True)
    time.sleep(0.05)
else:
    log('generate')
    text = sys.stdin.read()
    value = None
    if mode == 'scripted':
        if '你是中立的总结者' in text:
            value = {'conclusion': 'summary', 'candidates': []}
        elif '你是核验者' in text:
            value = {'passed': True, 'issues': [], 'corrected_summary': ''}
        elif '你是决策者' in text:
            value = {'conclusion': 'decision', 'confidence': 'high', 'dissent': [], 'approved_actions': []}
    print('```json\n' + json.dumps(value) + '\n```' if value else 'controlled reply', flush=True)
