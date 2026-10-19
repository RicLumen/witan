#!/usr/bin/env python3
"""Drive real NDJSON stdin through a PTY in VMs with broken Node pipe polling.

The server still reads its actual stdin. Responses go to regular files so Node's
stdout pipe anomaly cannot hide them; the test asserts their exact wire content.
"""
import os
import pty
import signal
import subprocess
import sys
import threading

master, slave = pty.openpty()
with open(sys.argv[1], 'w') as output, open(sys.argv[2], 'w') as error:
    process = subprocess.Popen(sys.argv[3:], stdin=slave, stdout=output, stderr=error, start_new_session=True)
    if os.environ.get('WITAN_MCP_TEST_PID'):
        with open(os.environ['WITAN_MCP_TEST_PID'], 'w') as pid_file:
            pid_file.write(str(process.pid))
    os.close(slave)

    def forward_input():
        try:
            while True:
                chunk = os.read(0, 4096)
                if not chunk:
                    break
                os.write(master, chunk)
            os.write(master, b'\x04')  # Terminal EOF, delivered as stdin 'end'.
        except OSError:
            pass

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda number, _frame: process.send_signal(number) if process.poll() is None else None)
    threading.Thread(target=forward_input, daemon=True).start()
    try:
        code = process.wait(timeout=20)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()
        code = 124
    finally:
        os.close(master)
    sys.exit(code if code >= 0 else 128 - code)
