"""Linux test-only OS reaper: wait for the Node host and its orphan zombies.
No signals or watchdogs here; the regression must make Node clean its own groups.
"""
import ctypes
import os
import subprocess
import sys

if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")
child = subprocess.Popen(sys.argv[1:])
code = child.wait()
with open(os.path.join(os.environ['TMPDIR'], 'node-host-exit.txt'), 'w') as marker:
    marker.write(str(code))
while True:
    try:
        os.waitpid(-1, 0)
    except ChildProcessError:
        break
sys.exit(code if code >= 0 else 128 - code)
