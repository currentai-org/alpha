output "certificate_validation_records" {
  description = "The DNS record that validates the certificate. Add it as a CNAME in the zone that holds the agent's name."
  value = [for o in aws_acm_certificate.this.domain_validation_options :
  { name = o.resource_record_name, type = o.resource_record_type, value = o.resource_record_value }]
}

output "alb_dns_name" {
  description = "Point agent_hostname at this with a CNAME."
  value       = aws_lb.this.dns_name
}

# deploy.sh reads the outputs below; README names what each becomes.

output "deploy" {
  description = "What deploy.sh needs to render each role's env and release it. No secrets."
  value = {
    stack        = var.stack
    region       = var.region
    bucket       = aws_s3_bucket.source.id
    env_param    = local.env_param
    instance_id  = { for k, v in aws_instance.host : k => v.id }
    agent_url    = "https://${var.agent_hostname}"
    alb_dns_name = aws_lb.this.dns_name
  }
}
