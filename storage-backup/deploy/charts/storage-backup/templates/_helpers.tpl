{{- define "storage-backup.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "storage-backup.serviceAccountName" -}}
{{ .Values.serviceAccount.name | default .Release.Name }}
{{- end -}}
