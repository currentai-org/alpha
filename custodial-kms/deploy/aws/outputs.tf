# The three settings the app reads (web/config: CUSTODIAL_MASTER_KMS_KEYS, CUSTODIAL_KMS_ROLE_ARN,
# CUSTODIAL_MASTER_ACTIVE). The kid is the deployment's choice, so these print the parts.
output "key_arn" {
  value = aws_kms_key.custodial_deleted.arn
}

output "role_arn" {
  value = aws_iam_role.app.arn
}

output "alias" {
  value = aws_kms_alias.custodial.name
}

output "alarm_topic_arn" {
  value = aws_sns_topic.key_changes.arn
}
