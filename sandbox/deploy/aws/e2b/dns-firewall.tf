# Embed's API always runs a PostHog client: an empty POSTHOG_API_KEY only silences its logs, and every 30 s it still
# posts team ids, sandbox ids and SDK details to app.posthog.com in the US. Nothing in Embed turns that
# off, so the VPC's resolver refuses the name instead. Blocked lookups still reach the query log (egress-logs.tf).

resource "aws_route53_resolver_firewall_domain_list" "blocked" {
  name    = "${local.name}-blocked"
  domains = ["posthog.com.", "*.posthog.com."]
}

resource "aws_route53_resolver_firewall_rule_group" "egress" {
  name = "${local.name}-egress"
}

resource "aws_route53_resolver_firewall_rule" "block" {
  name                    = "${local.name}-blocked"
  action                  = "BLOCK"
  block_response          = "NXDOMAIN"
  firewall_domain_list_id = aws_route53_resolver_firewall_domain_list.blocked.id
  firewall_rule_group_id  = aws_route53_resolver_firewall_rule_group.egress.id
  priority                = 100
}

resource "aws_route53_resolver_firewall_rule_group_association" "egress" {
  name                   = "${local.name}-egress"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.egress.id
  vpc_id                 = data.aws_security_group.e2b.vpc_id
  priority               = 101
}
