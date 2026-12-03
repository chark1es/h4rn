{{/*
Chart name and fully qualified name.
*/}}
{{- define "rein-connect.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "rein-connect.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "rein-connect.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "rein-connect.labels" -}}
helm.sh/chart: {{ include "rein-connect.chart" . }}
{{ include "rein-connect.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "rein-connect.selectorLabels" -}}
app.kubernetes.io/name: {{ include "rein-connect.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "rein-connect.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "rein-connect.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "rein-connect.secretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- printf "%s-secrets" (include "rein-connect.fullname" .) }}
{{- end }}
{{- end }}

{{- define "rein-connect.postgresServiceName" -}}
{{- printf "%s-postgres" (include "rein-connect.fullname" .) }}
{{- end }}

{{/*
The effective database URL. The chart-managed Secret computes and stores it;
this helper is only used by templates that need it for display or probes.
*/}}
{{- define "rein-connect.databaseUrl" -}}
{{- if .Values.secrets.databaseUrl }}
{{- .Values.secrets.databaseUrl }}
{{- else if .Values.postgres.enabled }}
{{- printf "postgres://%s:%s@%s:5432/%s" .Values.postgres.auth.username (urlquery (default "rein" .Values.postgres.auth.password)) (include "rein-connect.postgresServiceName" .) .Values.postgres.auth.database }}
{{- else if .Values.externalDatabase.url }}
{{- .Values.externalDatabase.url }}
{{- else }}
{{- printf "postgres://%s:%s@%s:%v/%s" .Values.externalDatabase.user (urlquery .Values.externalDatabase.password) .Values.externalDatabase.host .Values.externalDatabase.port .Values.externalDatabase.database }}
{{- end }}
{{- end }}

{{/*
Refuses to install over an h4rn-connect 1.x release without its names (ADR-066).

The chart was called h4rn-connect up to 1.3 and its resources were named after
it. Upgrading that release with the rein-connect defaults would create a second
StatefulSet and PVC and start the relay on an empty database. When the 1.x
release's Deployment is still there and no name override is set, rendering stops
and says which values keep the old StatefulSet, PVC, role and database.
`helm template` cannot look anything up, so it renders as a new install.
*/}}
{{- define "rein-connect.legacyGuard" -}}
{{- if and (not .Values.nameOverride) (not .Values.fullnameOverride) }}
{{- $legacyFull := printf "%s-%s" .Release.Name "h4rn-connect" }}
{{- if contains "h4rn-connect" .Release.Name }}
{{- $legacyFull = .Release.Name }}
{{- end }}
{{- $legacyFull = $legacyFull | trunc 63 | trimSuffix "-" }}
{{- $legacyRelay := lookup "apps/v1" "Deployment" .Release.Namespace $legacyFull }}
{{- if $legacyRelay }}
{{- fail (printf "this namespace holds the h4rn-connect 1.x release %s; upgrade it with --set nameOverride=h4rn-connect --set postgres.auth.username=h4rn --set postgres.auth.database=h4rn so it keeps its StatefulSet, volume and database (docs/self-hosting.md, \"Upgrading an h4rn deployment\")" $legacyFull) }}
{{- end }}
{{- end }}
{{- end }}
