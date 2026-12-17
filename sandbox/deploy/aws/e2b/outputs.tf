output "api_url" {
  description = "E2B_API_URL for the contract suite and the load harness."
  value       = module.e2b.api_url
}

output "team_key_parameter" {
  description = "The SSM SecureString holding E2B_API_KEY. Read it from there; this root never prints the key."
  value       = aws_ssm_parameter.team_key.name
}

output "session_command" {
  description = "Opens a shell on the instance through SSM, no SSH port open."
  value       = module.e2b.session_command
}
