#!/usr/bin/env python3
"""Sandbox of the runner user on a shared host (docs/multi-host.md). No root: Landlock and seccomp.

sshd runs it for every login with the bot's key, as the forced command of that key:
  restrict,port-forwarding,command="/usr/bin/python3 -I <home>/sandbox/enter.py" ssh-ed25519 ...
It confines itself and then runs what was asked for. If anything cannot be applied, nothing runs.

Inside: the runner folder is writable; system folders, the tools and the browser of the runner user are readable; the
graphics card works. Nothing else can be opened or listed, processes outside cannot be inspected, no unix stream socket can be
opened (so no user service manager, no container engine), and the listed local TCP ports cannot be reached.
"""
import ctypes, os, pwd, select, shlex, signal, socket, stat, struct, sys, threading, time

HOME = os.environ.get('ORBIT_SANDBOX_HOME') or pwd.getpwuid(os.getuid()).pw_dir
ROOT = os.path.join(HOME, 'orbit-runner')
BLOCKED_PORTS = {22, 2019, 4723, 5432, 5554, 5555, 5900, 6081, 6082, 8022, 8080, 8788, 9000}
READ_EXEC = ['/usr', '/bin', '/sbin', '/lib', '/lib64', os.path.join(HOME, 'tools'), os.path.join(HOME, '.cache/ms-playwright')]
READ_ONLY = ['/etc', '/sys', '/run/systemd/resolve', '/var/cache/fontconfig']
DEVICES = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty', '/dev/dri',
           '/dev/nvidia0', '/dev/nvidiactl', '/dev/nvidia-modeset', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools']

libc = ctypes.CDLL(None, use_errno=True)
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1, 2, 4, 8
ALL_FS = (1 << 15) - 1                        # every right of Landlock ABI 4
FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | (1 << 14)
CONNECT_TCP = 2


def fail(what):
    sys.stderr.write(f'orbit-sandbox: {what}\n')
    sys.exit(70)


def syscall(number, *args):
    result = libc.syscall(ctypes.c_long(number), *args)
    if result < 0:
        fail(f'system call {number}: {os.strerror(ctypes.get_errno())}')
    return result


def confine_files_and_ports():
    abi = libc.syscall(ctypes.c_long(444), None, ctypes.c_size_t(0), ctypes.c_uint(1))
    if abi < 4:
        fail('this kernel has no Landlock with network rules (ABI 4)')
    attr = ctypes.create_string_buffer(struct.pack('QQ', ALL_FS, CONNECT_TCP))
    ruleset = syscall(444, attr, ctypes.c_size_t(16), ctypes.c_uint(0))

    def allow(path, rights):
        try:
            fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(os.fstat(fd).st_mode):
            rights &= FILE_RIGHTS
        rule = ctypes.create_string_buffer(struct.pack('=Qi', rights, fd))
        syscall(445, ctypes.c_int(ruleset), ctypes.c_int(1), rule, ctypes.c_uint(0))
        os.close(fd)

    for path in READ_EXEC:
        allow(path, EXECUTE | READ_FILE | READ_DIR)
    for path in READ_ONLY:
        allow(path, READ_FILE | READ_DIR)
    # CUDA and Chrome write their thread names here; other users' and outside processes stay closed by the kernel.
    allow('/proc', READ_FILE | READ_DIR | WRITE_FILE | 1 << 14)
    for path in DEVICES:
        allow(path, READ_FILE | WRITE_FILE | READ_DIR)
    allow('/dev/shm', ALL_FS)
    allow(ROOT, ALL_FS)
    rule = ctypes.create_string_buffer(16)
    for port in range(1, 65536):
        if port not in BLOCKED_PORTS:
            struct.pack_into('QQ', rule, 0, CONNECT_TCP, port)
            syscall(445, ctypes.c_int(ruleset), ctypes.c_int(2), rule, ctypes.c_uint(0))
    if libc.prctl(38, 1, 0, 0, 0):            # no_new_privs: no setuid or setgid program gains anything
        fail('no_new_privs')
    syscall(446, ctypes.c_int(ruleset), ctypes.c_uint(0))


def drop_capabilities():
    """Nothing of root is left, whoever started this: with CAP_PERFMON a kernel from 6.15 on reads the environment and
    memory of any process past Landlock, and a root process would get its capabilities back from the bounding set."""
    with open('/proc/sys/kernel/cap_last_cap') as file:
        last = int(file.read())
    for capability in range(last + 1):
        if libc.prctl(24, ctypes.c_ulong(capability), 0, 0, 0) and 0 in os.getresuid():
            fail(f'capability {capability}: {os.strerror(ctypes.get_errno())}')
    libc.prctl(47, ctypes.c_ulong(4), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0))   # ambient ones
    header = ctypes.create_string_buffer(struct.pack('Ii', 0x20080522, 0))
    syscall(126, header, ctypes.create_string_buffer(24))   # effective, permitted, inheritable: none


def confine_sockets():
    """Internet and netlink sockets, unix ones only of the kinds that cannot reach a service; no io_uring around this."""
    load, jeq, jge, ret, band = 0x20, 0x15, 0x35, 0x06, 0x54
    allow, kill, errno = 0x7fff0000, 0x80000000, 0x00050000
    code = [
        (load, 0, 0, 4), (jeq, 1, 0, 0xc000003e), (ret, 0, 0, kill),          # x86_64 only
        (load, 0, 0, 0), (jge, 0, 1, 0x40000000), (ret, 0, 0, kill),          # no x32
        (jge, 0, 2, 425), (jge, 1, 0, 428), (ret, 0, 0, errno | 38),          # io_uring_*: not there
        (jeq, 0, 10, 41),                                                      # socket(family, type, ...)
        (load, 0, 0, 16), (jeq, 7, 0, 2), (jeq, 6, 0, 10), (jeq, 5, 0, 16), (jeq, 0, 3, 1),
        # A unix socket: SEQPACKET only (CUDA). It cannot connect to the stream sockets of systemd, D-Bus or Docker.
        (load, 0, 0, 24), (band, 0, 0, 0xf), (jeq, 1, 0, 5),
        (ret, 0, 0, errno | 1), (ret, 0, 0, allow),
        (jeq, 0, 6, 53),                                                      # socketpair(family, type, ...)
        (load, 0, 0, 24), (band, 0, 0, 0xf), (jeq, 2, 0, 1), (jeq, 1, 0, 5),
        (ret, 0, 0, errno | 1), (ret, 0, 0, allow),
        (ret, 0, 0, allow),
    ]
    program = ctypes.create_string_buffer(b''.join(struct.pack('HBBI', *line) for line in code))
    fprog = ctypes.create_string_buffer(struct.pack('HxxxxxxP', len(code), ctypes.addressof(program)))
    if libc.prctl(22, 2, fprog, 0, 0):
        fail(f'seccomp: {os.strerror(ctypes.get_errno())}')


def inside(fd_dir, name, flags):
    return os.open(name, flags | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd_dir)


def serve(job_dir, name):
    """One connection of the bot's tools: two FIFOs of the session on one side, the forwarded socket on the other."""
    conn = inside(job_dir, name, os.O_PATH | os.O_DIRECTORY)
    down = inside(conn, 'down', os.O_WRONLY | os.O_NONBLOCK)   # first: the session reads it as soon as `up` opens
    up = inside(conn, 'up', os.O_RDONLY | os.O_NONBLOCK)
    target = inside(job_dir, 'b.sock', os.O_PATH)
    if not (stat.S_ISFIFO(os.fstat(down).st_mode) and stat.S_ISFIFO(os.fstat(up).st_mode) and stat.S_ISSOCK(os.fstat(target).st_mode)):
        return
    link = socket.socket(socket.AF_UNIX)
    link.connect(f'/proc/self/fd/{target}')   # exactly the file that was checked
    os.set_blocking(down, True)
    reading = [up, link]
    while link in reading:
        for ready in select.select(reading, [], [])[0]:
            if ready is link:
                data = link.recv(65536)
                if not data:
                    reading.remove(link)
                while data:
                    data = data[os.write(down, data):]
            else:
                data = os.read(up, 65536)
                if data:
                    link.sendall(data)
                else:
                    reading.remove(up)
                    link.shutdown(socket.SHUT_WR)
    for fd in (conn, down, up, target):
        os.close(fd)
    link.close()


def broker(job):
    """Runs outside the sandbox for one run. It opens nothing but the job's own FIFOs and its own forwarded socket."""
    seen, parts = set(), ['run', job]
    while True:
        try:
            fd = os.open(ROOT, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
            for part in parts:
                step = inside(fd, part, os.O_PATH | os.O_DIRECTORY)
                os.close(fd)
                fd = step
            listing = os.open(f'/proc/self/fd/{fd}', os.O_RDONLY | os.O_DIRECTORY)
            for name in os.listdir(listing):
                if name.startswith('conn-') and name not in seen and len(seen) < 64:
                    seen.add(name)

                    def work(name=name):
                        own = os.dup(fd_copy[name])
                        try:
                            serve(own, name)
                        except OSError as error:
                            sys.stderr.write(f'orbit-sandbox: bridge: {error}\n')
                        finally:
                            os.close(own)
                            os.close(fd_copy.pop(name))
                    fd_copy[name] = os.dup(fd)
                    threading.Thread(target=work, daemon=True).start()
            os.close(listing)
            os.close(fd)
        except OSError:
            pass
        time.sleep(0.1)


fd_copy = {}


def main():
    command = os.environ.get('SSH_ORIGINAL_COMMAND')
    for folder in (os.path.join(ROOT, name) for name in ('', 'home', 'tmp')):
        os.makedirs(folder, mode=0o700, exist_ok=True)
    words = []
    try:
        words = shlex.split(command or '')
    except ValueError:
        pass
    if 'orbit-host' in words:
        at = words.index('orbit-host')
        rest = words[at + 1:]                  # op, root, key, job, ...
        if len(rest) > 3 and rest[0] == 'run' and rest[3].isalnum():
            parent = os.getpid()
            if os.fork() == 0:
                libc.prctl(1, signal.SIGKILL)  # ends with the run
                if os.getppid() != parent:
                    os._exit(0)
                null = os.open(os.devnull, os.O_RDWR)
                os.dup2(null, 0), os.dup2(null, 1)
                broker(rest[3])
                os._exit(0)
    env = dict(os.environ, HOME=os.path.join(ROOT, 'home'), TMPDIR=os.path.join(ROOT, 'tmp'),
               CLAUDE_CODE_TMPDIR=os.path.join(ROOT, 'tmp'),
               OPTIX_CACHE_PATH=os.path.join(ROOT, 'home', '.cache', 'optix'), PLAYWRIGHT_BROWSERS_PATH=os.path.join(HOME, '.cache/ms-playwright'),
               PATH=f"{ROOT}/bin:/usr/local/bin:/usr/bin:/bin")
    env.pop('SSH_ORIGINAL_COMMAND', None)
    env.pop('XDG_RUNTIME_DIR', None)
    env.pop('DBUS_SESSION_BUS_ADDRESS', None)
    os.chdir(os.path.join(ROOT, 'home'))
    confine_files_and_ports()
    drop_capabilities()
    confine_sockets()
    argv = ['/bin/bash', '-c', command] if command else ['/bin/bash', '--norc', '--noprofile']
    os.execve(argv[0], argv, env)


if __name__ == '__main__':
    main()
