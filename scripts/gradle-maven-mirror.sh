#!/usr/bin/env bash
# Point Gradle at Google's mirror of Maven Central before Maven Central itself.
#
# Maven Central answers GitHub's hosted runners with 429 often enough to fail
# the Android jobs, retries included (it blocked the kotlin-dsl plugin that
# the generated project's buildSrc needs). This writes a user-level init script
# that puts the mirror first for plugin resolution (buildSrc included) and for
# every project's buildscript and dependency repositories; the repositories the
# build declares stay as fallbacks. It also lets Gradle retry transient answers.
#
# CI runs it once per job before the first Gradle build. Harmless locally, but
# not needed there.

set -euo pipefail

gradle_home="${GRADLE_USER_HOME:-${HOME}/.gradle}"
mkdir -p "${gradle_home}/init.d"

cat >"${gradle_home}/init.d/rein-maven-mirror.gradle" <<'GRADLE'
def mirror = "https://maven-central.storage-download.googleapis.com/maven2/"
beforeSettings { settings ->
    settings.pluginManagement.repositories {
        maven { url = mirror }
        gradlePluginPortal()
    }
}
allprojects {
    buildscript.repositories { maven { url = mirror } }
    repositories { maven { url = mirror } }
}
GRADLE

properties="${gradle_home}/gradle.properties"
touch "${properties}"
grep -q "org.gradle.internal.repository.max.tentatives" "${properties}" || {
  echo "systemProp.org.gradle.internal.repository.max.tentatives=6"
  echo "systemProp.org.gradle.internal.repository.initial.backoff=2000"
} >>"${properties}"

echo "Gradle resolves Maven Central through ${gradle_home}/init.d/rein-maven-mirror.gradle"
