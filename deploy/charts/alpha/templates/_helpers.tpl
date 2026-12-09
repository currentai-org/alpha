{{- define "alpha.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "alpha.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}

{{- define "alpha.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "alpha.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- .Values.serviceAccount.name | default (include "alpha.fullname" .) -}}
{{- else -}}
{{- .Values.serviceAccount.name | default "default" -}}
{{- end -}}
{{- end -}}

{{- define "alpha.secretName" -}}
{{- .Values.secret.name | default (include "alpha.fullname" .) -}}
{{- end -}}

{{- define "alpha.image" -}}
{{- if .Values.image.digest -}}
{{ .Values.image.repository }}@{{ .Values.image.digest }}
{{- else -}}
{{ .Values.image.repository }}:{{ required "image.tag or image.digest must be set" .Values.image.tag }}
{{- end -}}
{{- end -}}

{{/* Every key the Secret may hold: the allowlist, plus the sandbox token when a sandbox is configured. */}}
{{- define "alpha.secretKeys" -}}
{{- $keys := concat .Values.secret.keys .Values.secret.optionalKeys -}}
{{- if and .Values.sandboxUrl (not (has "AGENT_SERVICE_TOKEN" $keys)) -}}
{{- $keys = append $keys "AGENT_SERVICE_TOKEN" -}}
{{- end -}}
{{- toJson (uniq $keys) -}}
{{- end -}}

{{/* The environment web and the worker share, as compose's &web-environment does. */}}
{{- define "alpha.env" -}}
{{- $secretKeys := include "alpha.secretKeys" . | fromJsonArray -}}
- name: PUBLIC_ORIGIN
  value: {{ required "publicOrigin must be set" .Values.publicOrigin | quote }}
- name: ORIGIN
  value: {{ .Values.publicOrigin | quote }}
{{- if .Values.sandboxUrl }}
- name: SANDBOX_URL
  value: {{ .Values.sandboxUrl | quote }}
{{- end }}
{{- if .Values.modelsFile }}
- name: ALPHA_MODELS_FILE
  value: /config/models.json
{{- end }}
{{- range $name, $value := merge (dict) .Values.extraEnv .Values.config }}
{{- if has $name $secretKeys }}
{{- fail (printf "%s is in the Secret's allowlist; it cannot also be a plain setting" $name) }}
{{- end }}
{{- if and (ne $value nil) (ne (toString $value) "") }}
- name: {{ $name }}
  value: {{ $value | toString | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{- define "alpha.volumes" -}}
- name: tmp
  emptyDir:
    sizeLimit: 256Mi
{{- if .Values.modelsFile }}
- name: config
  configMap:
    name: {{ include "alpha.fullname" . }}-models
{{- end }}
{{- end -}}

{{- define "alpha.volumeMounts" -}}
- name: tmp
  mountPath: /tmp
{{- if .Values.modelsFile }}
- name: config
  mountPath: /config
  readOnly: true
{{- end }}
{{- end -}}

{{/*
The Secret (or ExternalSecret) is a hook one weight before the migrate Job, so it exists when that Job runs on a
first install, before the chart's ordinary resources. before-hook-creation replaces it on each upgrade, which is
how a changed value reaches it. Being a hook, it is not deleted by `helm uninstall`: delete it by hand.
*/}}
{{- define "alpha.secretHookAnnotations" -}}
helm.sh/hook: pre-install,pre-upgrade
helm.sh/hook-weight: "-10"
helm.sh/hook-delete-policy: before-hook-creation
{{- end -}}
