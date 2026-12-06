output "instance_id" {
  value = aws_instance.host.id
}

output "env_secret" {
  description = "The Secrets Manager secret stack.sh env writes and the host reads"
  value       = aws_secretsmanager_secret.env.arn
}

output "files_bucket" {
  value = one(aws_s3_bucket.files[*].id)
}

output "db_instance" {
  value = one(aws_db_instance.this[*].identifier)
}

output "db_host" {
  value = one(aws_db_instance.this[*].address)
}

output "db_subnet_group" {
  value = one(aws_db_subnet_group.this[*].name)
}

output "db_security_group" {
  value = one(aws_security_group.db[*].id)
}

output "db_secret_arn" {
  description = "The Secrets Manager secret RDS keeps the database password in"
  value       = local.rds ? aws_db_instance.this[0].master_user_secret[0].secret_arn : null
}

output "host_role_arn" {
  description = "Add to a custodial KMS key's grants when the stack seals files under KMS (README.md)"
  value       = aws_iam_role.host.arn
}

output "role" {
  value = var.role
}

output "database" {
  value = var.database
}

output "files" {
  value = var.files
}

output "release_document" {
  description = "The SSM document a CI release sends: alpha-web-release with an image by digest"
  value       = aws_ssm_document.release.name
}

output "release_role_arn" {
  description = "The role a CI release assumes with GitHub's OIDC token; empty without release_github_subject"
  value       = one(aws_iam_role.release[*].arn)
}
