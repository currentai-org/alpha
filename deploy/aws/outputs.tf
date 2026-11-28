output "instance_id" {
  value = aws_instance.host.id
}

output "env_param" {
  description = "The SSM parameter stack.sh env writes and the host reads"
  value       = local.env_param
}

output "files_bucket" {
  value = aws_s3_bucket.files.id
}

output "db_instance" {
  value = aws_db_instance.this.identifier
}

output "db_host" {
  value = aws_db_instance.this.address
}

output "db_subnet_group" {
  value = aws_db_subnet_group.this.name
}

output "db_security_group" {
  value = aws_security_group.db.id
}

output "db_secret_arn" {
  description = "The Secrets Manager secret RDS keeps the database password in"
  value       = aws_db_instance.this.master_user_secret[0].secret_arn
}

output "host_role_arn" {
  description = "Add to a custodial KMS key's grants when the stack seals files under KMS (README.md)"
  value       = aws_iam_role.host.arn
}
