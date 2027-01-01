output "api_url" {
  description = "E2B_API_URL for the contract suite and the load harness."
  value       = module.e2b.api_url
}

output "vpc_id" {
  description = "E2B VPC ID to pass into a peered cluster VPC's peering requester."
  value       = data.aws_security_group.e2b.vpc_id
}

output "vpc_cidr" {
  description = "E2B VPC IPv4 CIDR block."
  value       = data.aws_vpc.e2b.cidr_block
}

output "security_group_id" {
  description = "E2B host security group ID."
  value       = data.aws_security_group.e2b.id
}

output "eip_public_dns" {
  description = "E2B EIP public DNS name; resolves to the host's private IP over a peered VPC with remote DNS resolution enabled."
  value       = data.aws_eip.e2b.public_dns
}

output "e2b_api_url" {
  description = "E2B_API_URL for a client reaching this host over VPC peering."
  value       = "http://${data.aws_eip.e2b.public_dns}:3000"
}

output "e2b_sandbox_url" {
  description = "E2B_SANDBOX_URL for a client reaching this host over VPC peering."
  value       = "http://${data.aws_eip.e2b.public_dns}:3002"
}

output "peering_status" {
  description = "Status of each accepted VPC peering connection (primary / secondary), or empty map when unpeered."
  value       = { for k, p in aws_vpc_peering_connection_accepter.peer : k => p.accept_status }
}

output "team_key_parameter" {
  description = "The SSM SecureString holding E2B_API_KEY. Read it from there; this root never prints the key."
  value       = aws_ssm_parameter.team_key.name
}

output "session_command" {
  description = "Opens a shell on the instance through SSM, no SSH port open."
  value       = module.e2b.session_command
}
