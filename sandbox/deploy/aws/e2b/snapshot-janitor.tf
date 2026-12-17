# Installs snapshot-janitor.sh on every instance carrying the stack's tag, as an hourly systemd timer. State Manager
# reapplies it to a replaced instance, so a new host starts deleting orphaned snapshots without a hand step.
resource "aws_ssm_document" "snapshot_janitor" {
  name          = "${local.name}-snapshot-janitor"
  document_type = "Command"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Hourly: delete snapshot files of builds Embed's database no longer lists"
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "snapshotJanitor"
      inputs = {
        runCommand = [<<-EOT
          set -eu
          install -d /opt/e2b/janitor
          base64 -d > /opt/e2b/janitor/snapshot-janitor.sh <<'B64'
          ${filebase64("${path.module}/snapshot-janitor.sh")}
          B64
          chmod 0755 /opt/e2b/janitor/snapshot-janitor.sh
          cat > /etc/systemd/system/e2b-snapshot-janitor.service <<'UNIT'
          [Unit]
          Description=Delete snapshot files of builds Embed no longer lists
          [Service]
          Type=oneshot
          ExecStart=/opt/e2b/janitor/snapshot-janitor.sh
          UNIT
          cat > /etc/systemd/system/e2b-snapshot-janitor.timer <<'UNIT'
          [Unit]
          Description=Run the E2B snapshot janitor hourly
          [Timer]
          OnBootSec=15min
          OnUnitActiveSec=1h
          [Install]
          WantedBy=timers.target
          UNIT
          systemctl daemon-reload
          systemctl enable --now e2b-snapshot-janitor.timer
        EOT
        ]
      }
    }]
  })
}

resource "aws_ssm_association" "snapshot_janitor" {
  name = aws_ssm_document.snapshot_janitor.name
  targets {
    key    = "tag:Name"
    values = [local.name]
  }
}
