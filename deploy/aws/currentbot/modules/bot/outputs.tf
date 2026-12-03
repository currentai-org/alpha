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
  description = "The parameters the host reads, which release.sh writes: the eleven secrets and the config. Names only."
  value       = [for k in concat(local.secrets, ["config"]) : "${local.prefix}/${k}"]
}

output "images_bucket" {
  value = aws_s3_bucket.images.id
}

output "secrets_key" {
  description = "The key the eleven secrets are encrypted under; release.sh reads it from the instance's tags."
  value       = aws_kms_alias.secrets.name
}

output "snapshot_policy_id" {
  description = "The DLM policy that snapshots the data volume daily."
  value       = aws_dlm_lifecycle_policy.data.id
}
