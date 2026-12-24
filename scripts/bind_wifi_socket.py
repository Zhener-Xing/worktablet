"""Scope one inherited worktablet TCP listener to the Mac's Wi-Fi interface."""
import re
import socket
import subprocess
import sys


# Darwin netinet/in.h. Some macOS Python builds omit this constant.
IP_BOUND_IF = getattr(socket, "IP_BOUND_IF", 25)


def wifi_device(ports):
    for block in re.split(r"\n\s*\n", ports.strip()):
        lines = block.splitlines()
        if len(lines) < 2 or lines[0].partition(":")[2].strip() not in ("Wi-Fi", "AirPort"):
            continue
        name = lines[1].partition(":")[2].strip()
        if re.fullmatch(r"en[0-9]+", name):
            return name
    raise ValueError("Wi-Fi interface unavailable")


def bind_interface(listener, name):
    if sys.platform != "darwin" or listener.family != socket.AF_INET or listener.type != socket.SOCK_STREAM:
        raise ValueError("Requires a macOS IPv4 TCP socket")
    index = socket.if_nametoindex(name)
    listener.setsockopt(socket.IPPROTO_IP, IP_BOUND_IF, index)
    if listener.getsockopt(socket.IPPROTO_IP, IP_BOUND_IF) != index:
        raise OSError("Wi-Fi interface readback failed")


def main():
    if sys.platform != "darwin":
        return 1
    ports = subprocess.check_output(
        ["/usr/sbin/networksetup", "-listallhardwareports"], text=True, timeout=3
    )
    name = wifi_device(ports)
    # fd 3 is a duplicate of the media listener. No BLE or control socket is passed.
    with socket.socket(fileno=3) as listener:
        bind_interface(listener, name)
    print(name)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError):
        sys.exit(1)
