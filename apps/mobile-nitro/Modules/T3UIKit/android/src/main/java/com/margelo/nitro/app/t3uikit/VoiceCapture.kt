package com.margelo.nitro.app.t3uikit

import android.webkit.PermissionRequest

internal object VoiceCapture {
  const val origin = "https://voice.t3.invalid/"

  fun allowed(
    current: Boolean,
    document: String?,
    requester: String,
    resources: Array<String>,
    microphoneGranted: Boolean,
  ): Boolean =
    current && microphoneGranted && document == origin &&
      requester.removeSuffix("/") == origin.removeSuffix("/") &&
      resources.singleOrNull() == PermissionRequest.RESOURCE_AUDIO_CAPTURE
}
