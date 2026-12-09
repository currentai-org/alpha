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
      # compact: with no sandbox_image the document is byte-for-byte what it was.
      inputs = { runCommand = compact([file("${path.module}/host-config.sh"), local.sandbox_template_command]) }
    }]
  })
}

# With sandbox_image set, the same run makes the host's `sandbox` template that signed image (host-template.sh), so a
# replaced host builds its own template and no host image is ever baked. A new image changes this document, and
# State Manager runs a changed document on every host at once.
locals {
  sandbox_template_files = ["host-template.sh", "build.mjs", "smoke.mjs", "sigstore-trusted-root.json"]
  sandbox_template_command = var.sandbox_image == "" ? "" : join("\n", concat(
    ["sandbox_dir=$(mktemp -d)"],
    [for f in local.sandbox_template_files :
    "echo '${filebase64("${path.module}/../../e2b-template/${f}")}' | base64 -d > \"$sandbox_dir/${f}\""],
    ["SANDBOX_IMAGE='${var.sandbox_image}' bash \"$sandbox_dir/host-template.sh\" \"$sandbox_dir\"", "rm -rf \"$sandbox_dir\""],
  ))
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
