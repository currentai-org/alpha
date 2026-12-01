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
  description = "The parameters the host reads: the four secrets and the config. Names only."
  value       = concat([for p in aws_ssm_parameter.secret : p.name], [aws_ssm_parameter.config.name])
}

output "images_bucket" {
  value = aws_s3_bucket.images.id
}
