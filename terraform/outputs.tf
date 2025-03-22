output "alb_dns" {
  value = aws_lb.main.dns_name
}

output "api_endpoint" {
  value = "https://${var.subdomain}.${var.domain_name}"
}
