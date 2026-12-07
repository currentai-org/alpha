{{- define "sandbox.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "sandbox.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "sandbox.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "sandbox.secretName" -}}
{{- .Values.secret.name | default (include "sandbox.fullname" .) -}}
{{- end -}}

{{- define "sandbox.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ required "image.tag or image.digest must be set" .Values.image.tag }}
{{- end -}}
{{- end -}}

{{/* Every key the Secret may hold: the allowlist, plus E2B's key with the e2b backend. */}}
{{- define "sandbox.secretKeys" -}}
{{- $keys := concat .Values.secret.keys .Values.secret.optionalKeys -}}
{{- if eq .Values.backend "e2b" -}}
{{- $keys = append $keys "E2B_API_KEY" -}}
{{- end -}}
{{- toJson (uniq $keys) -}}
{{- end -}}
