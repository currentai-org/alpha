# Each output is a map by environment.

output "instance_id" {
  value = { for k, b in module.bot : k => b.instance_id }
}

output "host_role_arn" {
  value = { for k, b in module.bot : k => b.host_role_arn }
}

output "data_volume_id" {
  value = { for k, b in module.bot : k => b.data_volume_id }
}

output "parameters" {
  description = "The parameters each host may read (modules/bot/outputs.tf). Names only."
  value       = { for k, b in module.bot : k => b.parameters }
}

output "images_bucket" {
  value = { for k, b in module.bot : k => b.images_bucket }
}

output "secrets_key" {
  value = { for k, b in module.bot : k => b.secrets_key }
}

output "snapshot_policy_id" {
  value = { for k, b in module.bot : k => b.snapshot_policy_id }
}

output "outbound" {
  value = { for k, b in module.bot : k => b.outbound }
}

output "fixed_address" {
  value = { for k, b in module.bot : k => b.fixed_address }
}
