output "backup_bucket" {
  description = "Where snapshots land. The job's BACKUP_S3_BUCKET."
  value       = aws_s3_bucket.backup.id
}

output "deploy" {
  description = "What deploy.sh needs to render the job's env and release it. No secrets."
  value = {
    stack          = var.stack
    region         = var.region
    source_bucket  = aws_s3_bucket.source.id
    backup_bucket  = aws_s3_bucket.backup.id
    s3_endpoint    = "https://s3.${var.region}.amazonaws.com"
    env_param      = local.env_param
    instance_id    = aws_instance.host.id
    retention_days = var.retention_days
  }
}

output "vault" {
  description = "The compliance-locked vault holding the bucket's recovery points, or null (vault.tf)."
  value       = one(aws_backup_vault.locked[*].name)
}
