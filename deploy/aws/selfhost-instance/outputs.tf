output "public_ip" {
  value = aws_eip.host.public_ip
}

output "hostname" {
  value = local.hostname
}

output "instance_id" {
  value = aws_instance.host.id
}
