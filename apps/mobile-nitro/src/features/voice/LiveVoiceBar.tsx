import { useAtomValue } from "@effect/atom-react";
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
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { getNativeVoice } from "../../state/voice.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { type RunScript, WebView } from "../../ui/WebView.tsx";
import { useGlobalVoiceInput } from "./voiceSession.ts";
import voiceScript from "./voiceStream.generated.ts";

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
  const voice = getNativeVoice();
  const permission = voice.microphonePermission();
  const granted =
    permission === "granted" ||
    (permission !== "denied" && (await voice.requestMicrophonePermission()));
  return granted && !signal.aborted && currentAppState() === "active";
}

function LiveCall({ environmentId, projectId }: Target) {
  const m = useMessages();
  const theme = useTheme();
  const [session] = useState(() =>
    createMobileVoiceSession(
      mobileVoiceTransport(appAtomRegistry, rpc, environmentId),
      projectId,
      requestMicrophone,
    ),
  );
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    const off = onAppStateChange((next) => {
      if (next === "background") session.background();
    });
    return () => {
      off();
      session.end();
    };
  }, [session]);
  const labels = voiceControls(state);
  return (
    <View layout={{ gap: 4, paddingVertical: 4 }}>
      {labels.error ? (
        <Text fontSize={14} color={theme.danger} numberOfLines={0}>
          {m(labels.error)}
        </Text>
      ) : null}
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "flex-end",
          gap: 8,
        }}
      >
        {labels.start ? (
          <Button
            label={m(labels.start)}
            icon="waveform"
            large
            onPress={() => void session.start()}
          />
        ) : (
          <>
            <Text layout={{ flexGrow: 1 }} fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(labels.status)}
            </Text>
            {labels.mute ? (
              <Button label={m(labels.mute)} large onPress={session.toggleMute} />
            ) : null}
            <Button label={m(labels.end)} tone="danger" large onPress={session.end} />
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
  const run = useRef<RunScript | null>(null);
  const [source] = useState(() => ({
    html: voiceDocument(voiceScript, generation),
    baseURL: voiceDocumentOrigin,
    voice: true,
  }));
  const fail = () => session.fail(generation);
  return (
    <WebView
      layout={{ position: "absolute", width: 1, height: 1 }}
      source={source}
      ephemeral
      nested
      scrollEnabled={false}
      mediaPlaybackRequiresUserAction={false}
      allowedURLs={["about:blank", voiceDocumentOrigin]}
      onAttach={(_, execute) => {
        run.current = execute;
        return () => {
          run.current = null;
        };
      }}
      onMessage={(data) => session.receive(data, (script) => run.current?.(script))}
      onLoadError={fail}
      onTerminate={fail}
    />
  );
}
