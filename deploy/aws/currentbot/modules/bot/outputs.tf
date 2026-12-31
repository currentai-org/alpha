output "instance_id" {
  value = aws_instance.host.id
}

output "host_role_arn" {
  value = aws_iam_role.host.arn
}

output "data_volume_id" {
  value = aws_ebs_volume.data.id
}

output "parameters" {
  description = "The parameters the host may read: the secrets and the config, which release.sh writes, then host_parameters, which it does not. Names only."
  value       = [for k in local.readable : "${local.prefix}/${k}"]
}

output "images_bucket" {
  value = aws_s3_bucket.images.id
}

output "secrets_key" {
  description = "The key the secrets are encrypted under; release.sh reads it from the instance's tags."
  value       = aws_kms_alias.secrets.name
}

output "snapshot_policy_id" {
  description = "The DLM policy that snapshots the data volume daily."
  value       = aws_dlm_lifecycle_policy.data.id
}

output "alarm_arns" {
  description = "This environment's alarms, which the root's Slack rule matches."
  value = [for a in [aws_cloudwatch_metric_alarm.system_check, aws_cloudwatch_metric_alarm.instance_check,
    aws_cloudwatch_metric_alarm.ebs_check, aws_cloudwatch_metric_alarm.snapshot_failed,
    aws_cloudwatch_metric_alarm.heartbeat, aws_cloudwatch_metric_alarm.withheld,
  aws_cloudwatch_metric_alarm.brief_not_sent] : a.arn]
}

output "outbound" {
  description = "Everywhere the host's security group lets it reach, as protocol, port and range."
  value = [for r in concat([aws_vpc_security_group_egress_rule.https], aws_vpc_security_group_egress_rule.private_link[*]) :
  "${r.ip_protocol} ${r.from_port} ${r.cidr_ipv4}"]
}

output "fixed_address" {
  description = "The Elastic IP the bot's requests leave from, for Slack's IP allow-list. Null without one."
  value       = one(aws_eip.host[*].public_ip)
}
