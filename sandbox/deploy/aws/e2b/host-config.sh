#!/bin/bash
# Run by host-config.tf's SSM document on every instance carrying the stack's tag: the sandbox firewall, and the
# journal and SSM agent settings that keep a loaded host observable. Idempotent: State Manager runs it on every new
# instance, on changes, and every 30 minutes.
set -euo pipefail
# On a fresh instance this runs while cloud-init's own apt still holds the dpkg lock, so wait for it.
cloud-init status --wait >/dev/null || true

# The journal survives a reboot and is capped, and neither it nor the SSM agent is the OOM killer's first pick: a
# host with most of its memory in hugepages has little left, and a host whose journal and agent died stays up but can
# no longer be reached or read.
journald_conf() { cat /etc/systemd/journald.conf.d/10-persistent.conf /etc/systemd/system/systemd-journald.service.d/10-oom.conf 2>/dev/null || true; }
before=$(journald_conf)
install -d /etc/systemd/journald.conf.d /etc/systemd/system/systemd-journald.service.d \
  /etc/systemd/system/snap.amazon-ssm-agent.amazon-ssm-agent.service.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=1G\n' > /etc/systemd/journald.conf.d/10-persistent.conf
printf '[Service]\nOOMScoreAdjust=-900\n' > /etc/systemd/system/systemd-journald.service.d/10-oom.conf
printf '[Service]\nOOMScoreAdjust=-900\n' > /etc/systemd/system/snap.amazon-ssm-agent.amazon-ssm-agent.service.d/10-oom.conf
systemctl daemon-reload
# Restarted only when its settings changed, so the scheduled re-run leaves a running journal alone.
[ "$before" = "$(journald_conf)" ] || systemctl restart systemd-journald
# The agent takes its new score at its next start; restarting it here would cut off the command running this.

# The firewall lives in its own script and unit so a reboot re-applies it once Docker is up; nothing
# here is persisted by iptables itself.
cat > /usr/local/sbin/e2b-host-firewall <<'FW'
#!/bin/bash
set -euo pipefail
# Defence in depth under E2B's own egress deny list, so a bug there is not the only thing in the way.
# Cloud metadata hands out this instance's role, which can read Embed's .env (admin token, team key). Boot is done
# by now (cloud-init has finished), so only the SSM agent and what it runs may ask.
# E2B's egress proxy runs in the orchestrator's container on the host network, so this also stops a proxied
# request from a sandbox, which the hop limit of 1 does not.
# Both chains are rebuilt in one iptables-restore transaction: declaring a chain empties it and the rules follow in
# the same commit, so State Manager's scheduled re-run never leaves either chain empty, even for a moment.
iptables-restore --noflush <<'RULES'
*filter
:POTLUCK_IMDS - [0:0]
-A POTLUCK_IMDS -m cgroup --path system.slice/snap.amazon-ssm-agent.amazon-ssm-agent.service -j RETURN
-A POTLUCK_IMDS -j REJECT
:POTLUCK_GUEST - [0:0]
-A POTLUCK_GUEST -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A POTLUCK_GUEST -d 10.0.0.0/8 -j DROP
-A POTLUCK_GUEST -d 100.64.0.0/10 -j DROP
-A POTLUCK_GUEST -d 127.0.0.0/8 -j DROP
-A POTLUCK_GUEST -d 169.254.0.0/16 -j DROP
-A POTLUCK_GUEST -d 172.16.0.0/12 -j DROP
-A POTLUCK_GUEST -d 192.168.0.0/16 -j DROP
COMMIT
RULES
iptables -C OUTPUT -d 169.254.169.254 -j POTLUCK_IMDS 2>/dev/null || iptables -I OUTPUT 1 -d 169.254.169.254 -j POTLUCK_IMDS
# A guest's own packets that are forwarded rather than proxied never start a connection to private, loopback or
# link-local addresses (POTLUCK_GUEST): the same ranges E2B denies, enforced here as well. `veth-N` is E2B's
# per-sandbox host end; Docker's own container veths are bridge ports and never match.
iptables -C DOCKER-USER -i veth-+ -j POTLUCK_GUEST 2>/dev/null || iptables -I DOCKER-USER 1 -i veth-+ -j POTLUCK_GUEST
FW
chmod 700 /usr/local/sbin/e2b-host-firewall
cat > /etc/systemd/system/e2b-host-firewall.service <<'UNIT'
[Unit]
Description=E2B host firewall
After=docker.service
Wants=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/e2b-host-firewall

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
# Enabled for reboots, but run directly now: a start job here could wait on whatever boot unit is still running.
systemctl enable e2b-host-firewall.service >/dev/null
/usr/local/sbin/e2b-host-firewall
