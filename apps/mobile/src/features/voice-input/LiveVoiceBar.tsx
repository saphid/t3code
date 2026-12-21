import { useAtomValue } from "@effect/atom-react";
import { useIsFocused } from "@react-navigation/native";
import {
  canStartLiveVoice,
  createMobileVoiceSession,
  createVoiceLiveEnvironmentAtoms,
  mobileVoiceTransport,
  voiceDocument,
  voiceDocumentOrigin,
  voiceControls,
} from "@t3tools/client-runtime/voice-live";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import voiceScript from "@t3tools/mobile-voice-stream";
import { useMessages } from "gt-react-native";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, View } from "react-native";
import { WebView } from "react-native-webview";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceRecordingPermission } from "./voiceRecordingPermission";

const rpc = createVoiceLiveEnvironmentAtoms(connectionAtomRuntime);
interface Target {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export function LiveVoiceBar({ environmentId, projectId }: Target) {
  const focused = useIsFocused();
  const canOperate = useAtomValue(rpc.startSession.permissionAtom(environmentId));
  const enabled = useAtomValue(environmentPresentations.presentationAtom(environmentId), (p) =>
    canStartLiveVoice(p?.serverConfig, p?.connection.phase === "connected", canOperate),
  );
  if (!focused || !enabled) return null;
  return (
    <AvailableCall
      key={JSON.stringify([environmentId, projectId])}
      environmentId={environmentId}
      projectId={projectId}
    />
  );
}

function AvailableCall(props: Target) {
  const { isBusy } = useGlobalVoiceInput();
  return isBusy ? null : <LiveCall {...props} />;
}

async function requestMicrophone(signal: AbortSignal) {
  const permission = createVoiceRecordingPermission(() => {});
  const dispose = () => permission.dispose();
  signal.addEventListener("abort", dispose, { once: true });
  try {
    const result = await permission.requestPermission();
    return result.granted && !signal.aborted && AppState.currentState === "active";
  } finally {
    signal.removeEventListener("abort", dispose);
    dispose();
  }
}

function LiveCall({ environmentId, projectId }: Target) {
  const m = useMessages();
  const [session] = useState(() =>
    createMobileVoiceSession(
      mobileVoiceTransport(appAtomRegistry, rpc, environmentId),
      projectId,
      requestMicrophone,
    ),
  );
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Release WebRTC capture on native background and route teardown.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "background") session.background();
    });
    return () => {
      subscription.remove();
      session.end();
    };
  }, [session]);
  const labels = voiceControls(state);
  return (
    <View className="gap-1 px-2 py-1">
      {labels.error ? (
        <AppText accessibilityRole="alert" className="text-sm text-danger-foreground">
          {m(labels.error)}
        </AppText>
      ) : null}
      <View className="flex-row flex-wrap items-center justify-end gap-2">
        {labels.start ? (
          <Button label={m(labels.start)} icon="waveform" onPress={() => void session.start()} />
        ) : (
          <>
            <AppText className="grow text-sm text-foreground-muted">{m(labels.status)}</AppText>
            {labels.mute ? <Button label={m(labels.mute)} onPress={session.toggleMute} /> : null}
            <Button label={m(labels.end)} tone="danger" onPress={session.end} />
          </>
        )}
      </View>
      {"generation" in state ? (
        <VoiceDocument key={state.generation} generation={state.generation} session={session} />
      ) : null}
    </View>
  );
}

function VoiceDocument({
  generation,
  session,
}: {
  readonly generation: number;
  readonly session: ReturnType<typeof createMobileVoiceSession>;
}) {
  const view = useRef<WebView<object>>(null);
  const [source] = useState(() => ({
    html: voiceDocument(voiceScript, generation),
    baseUrl: voiceDocumentOrigin,
  }));
  const fail = () => session.fail(generation);
  return (
    <View
      pointerEvents="none"
      className="absolute size-px overflow-hidden"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <WebView<object>
        ref={view}
        source={source}
        incognito
        scrollEnabled={false}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        setSupportMultipleWindows={false}
        // Nonmatching origins go to Linking before the navigation guard runs. Check every URL here.
        originWhitelist={["*"]}
        onShouldStartLoadWithRequest={({ url }) =>
          url === voiceDocumentOrigin || url === "about:blank"
        }
        onMessage={(event) =>
          session.receive(event.nativeEvent.data, (script) =>
            view.current?.injectJavaScript(script),
          )
        }
        onError={fail}
        onContentProcessDidTerminate={fail}
        onRenderProcessGone={fail}
      />
    </View>
  );
}
