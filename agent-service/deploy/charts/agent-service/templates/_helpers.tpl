{{- define "agent-service.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "agent-service.appName" -}}
{{ .Release.Name }}-app
{{- end -}}

{{- define "agent-service.gatewayName" -}}
{{ .Release.Name }}-gateway
{{- end -}}
