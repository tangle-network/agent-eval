#!/usr/bin/env python3
"""Run one attempt or check inside a cloud-sandbox compute play and record its CPU.

  python3 -I attempt_driver.py <name> <wall cap seconds> <out dir> -- <command> [args...]

Runs the command with its working directory unchanged, stops it at the wall cap (SIGTERM to its process group, then
SIGKILL after 30 s), kills whatever is left of that process group before the final reading in every case, and writes <out dir>/<name>.cpu.json with: the command, exit status, wall seconds, the attempt's own CPU (user and
system seconds of the command and every descendant it waited for, from getrusage(RUSAGE_CHILDREN)), and the box
cgroup's CPU over the same interval (usage_usec delta of /sys/fs/cgroup/cpu.stat, which also counts anything else
running in the box). The registration reports the cgroup delta as the attempt's core-seconds and the rusage figure
beside it. Standard library only."""
import json, os, resource, signal, subprocess, sys, time


def cgroup_usec():
    try:
        for line in open('/sys/fs/cgroup/cpu.stat'):
            k, v = line.split()
            if k == 'usage_usec':
                return int(v)
    except OSError:
        pass
    try:
        return int(open('/sys/fs/cgroup/cpuacct/cpuacct.usage').read()) // 1000
    except OSError:
        return None


def signal_group(pgid, sig):
    try:
        os.killpg(pgid, sig)
    except ProcessLookupError:
        pass


def live_members(pgid):
    """Pids in process group pgid that can still run: from /proc/<pid>/stat, zombies (Z) and dead (X) excluded."""
    out = []
    for d in os.listdir('/proc'):
        if not d.isdigit():
            continue
        try:
            stat = open(f'/proc/{d}/stat').read()
        except OSError:
            continue
        fields = stat[stat.rindex(')') + 2:].split()  # after "pid (comm) ": state ppid pgrp ...
        if int(fields[2]) == pgid and fields[0] not in ('Z', 'X'):
            out.append(int(d))
    return out


def group_gone(pgid, timeout=30.0):
    """Wait until no process that can still run is left in process group pgid (zombies do not count); returns at once
    when /proc is unavailable."""
    if not os.path.isdir('/proc'):
        return
    end = time.time() + timeout
    while time.time() < end and live_members(pgid):
        time.sleep(0.2)


def main():
    if len(sys.argv) < 6 or sys.argv[4] != '--':
        sys.exit('usage: attempt_driver.py <name> <wall cap seconds> <out dir> -- <command> [args...]')
    name, cap, out, cmd = sys.argv[1], float(sys.argv[2]), sys.argv[3], sys.argv[5:]
    os.makedirs(out, exist_ok=True)
    r0, c0, t0 = resource.getrusage(resource.RUSAGE_CHILDREN), cgroup_usec(), time.time()
    with open(os.path.join(out, name + '.stdout'), 'wb') as so, open(os.path.join(out, name + '.stderr'), 'wb') as se:
        p = subprocess.Popen(cmd, stdout=so, stderr=se, start_new_session=True)
        stopped = None
        try:
            rc = p.wait(timeout=cap)
        except subprocess.TimeoutExpired:
            stopped = 'wall cap'
            signal_group(p.pid, signal.SIGTERM)
            try:
                rc = p.wait(timeout=30)
            except subprocess.TimeoutExpired:
                rc = None
        # The leader may exit while workers in its process group live on (they ignored SIGTERM, or it never waited
        # for them). Kill the whole group, whatever happened, and wait until it is empty, so no worker outlives this
        # record or charges its CPU to the next attempt in the same box.
        signal_group(p.pid, signal.SIGKILL)
        if rc is None:
            rc = p.wait()
        group_gone(p.pid)
    t1, c1, r1 = time.time(), cgroup_usec(), resource.getrusage(resource.RUSAGE_CHILDREN)
    rec = {'name': name, 'command': cmd, 'exit': rc, 'stoppedBy': stopped, 'wallSeconds': round(t1 - t0, 3),
           'rusageUserSeconds': round(r1.ru_utime - r0.ru_utime, 3), 'rusageSystemSeconds': round(r1.ru_stime - r0.ru_stime, 3),
           'cgroupCpuSeconds': None if c0 is None or c1 is None else round((c1 - c0) / 1e6, 3),
           'nproc': os.cpu_count(), 'startedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(t0))}
    json.dump(rec, open(os.path.join(out, name + '.cpu.json'), 'w'), indent=1)
    print(json.dumps(rec))
    sys.exit(0 if rc == 0 else 1)


if __name__ == '__main__':
    main()
