# State Manager applies host-config.sh to every instance carrying the stack's Name tag, so a replaced instance comes
# back with the sandbox firewall, a persistent journal and an OOM-protected SSM agent before anyone reaches it.
resource "aws_ssm_document" "host_config" {
  name          = "${local.name}-host-config"
  document_type = "Command"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Apply the sandbox firewall and the journal and SSM agent settings"
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "hostConfig"
      inputs = { runCommand = [file("${path.module}/host-config.sh")] }
    }]
  })
}

# It also runs every 30 minutes. State Manager does not retry a run it could not deliver (a new host's first run can
# come back Undeliverable), and the schedule puts back anything changed by hand.
resource "aws_ssm_association" "host_config" {
  name                = aws_ssm_document.host_config.name
  schedule_expression = "rate(30 minutes)"
  targets {
    key    = "tag:Name"
    values = [local.name]
  }
}
