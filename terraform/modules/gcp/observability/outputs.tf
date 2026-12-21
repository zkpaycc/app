output "pager_notification_channel_id" {
  description = "Cloud Monitoring notification channel ID for page-severity alerts."
  value       = google_monitoring_notification_channel.pager.id
}

output "team_notification_channel_id" {
  description = "Cloud Monitoring notification channel ID for ticket-severity alerts."
  value       = google_monitoring_notification_channel.team.id
}

output "api_uptime_check_id" {
  description = "External HTTPS uptime check ID for API /readyz."
  value       = google_monitoring_uptime_check_config.api_readyz.uptime_check_id
}
