#!/bin/sh
# Engine test (AFD-492): stands in for ssh (ANSIBLE_SSH_EXECUTABLE) with no server. As sshd does,
# it gives the command a terminal when asked with -tt, which merges its two output streams.
tty=no
for last in "$@"; do
  [ "$last" = "-tt" ] && tty=yes
done
[ "$tty" = yes ] && exec script -qec "$last" /dev/null
exec sh -c "$last"
