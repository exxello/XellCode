import { useAtomValue } from "@effect/atom-react";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  readHostCredentialSettings,
  sourceControlClients,
  sourceControlHostSettingsFields,
  sourceControlProviderReady,
  sourceControlProviderSummary,
  type SourceControlDefinition,
  type SourceControlHostCredentials,
  type SourceControlHostSettings,
} from "@t3tools/client-runtime/source-control-clients";
import {
  addVcsPluginModule,
  isVcsDiscoveryItemEnabled,
  removeVcsPluginModule,
  toggleVcsPluginMap,
  vcsCapabilitySummaryLabels,
  vcsDiscoveryItemSummary,
} from "@t3tools/client-runtime/vcs-plugins";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import type { VcsDriverKind } from "@t3tools/contracts/vcs";
import * as Option from "effect/Option";
import { useNavigation } from "@react-navigation/native";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";
import { tryOpenExternalUrl } from "../../../lib/openExternalUrl";

import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { SecretTextInput } from "../../../components/ui/SecretTextInput";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { ConnectionFormField } from "../../connection/ConnectionFormField";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import { ListChoiceRow as SettingsChoiceRow } from "../../../components/ui/ListChoiceRow";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsProviderRow } from "./SettingsProviderRow";
import { SettingsSection } from "./SettingsSection";

const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0], m: M) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : m(msg("The settings could not be saved."));
};

const hasToken = (token: SettingsSecretValue | undefined) =>
  typeof token === "string" ? token.length > 0 : token !== undefined;

/**
 * Every VCS plugin and hosting integration each selected environment knows: whether each VCS
 * plugin is enabled, which hosting providers are offered, and host credentials.
 */
export function SourceControlProvidersSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}) {
  const gt = useGT();
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentProviders
          key={environment.environmentId}
          environment={environment}
          vcsTitle={
            props.environments.length > 1
              ? gt`Version Control · ${{ environment: environment.label }}`
              : gt`Version Control`
          }
          title={
            props.environments.length > 1
              ? gt`Source control providers · ${{ environment: environment.label }}`
              : gt`Source control providers`
          }
          disabled={!props.canWrite(environment.environmentId)}
        />
      ))}
    </>
  );
}

function EnvironmentProviders(props: {
  readonly environment: SettingsTarget;
  readonly vcsTitle: string;
  readonly title: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environment } = props;
  const { environmentId } = environment;
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control settings",
  });
  const navigation = useNavigation();
  const [moduleDraft, setModuleDraft] = useState("");
  const vcsItems = discovery.data?.versionControlSystems ?? [];
  const items = discovery.data?.sourceControlProviders ?? [];
  const settings = environment.serverConfig.settings;
  const offered = settings.offeredSourceControlProviders;
  const enabledVcsPlugins = settings.enabledVcsPlugins;
  const defaultVcsPlugin = settings.defaultVcsPlugin ?? null;
  const vcsPluginModules = settings.vcsPluginModules ?? [];
  const disabled = props.disabled || !canUpdate;
  const enabledVcsItems = vcsItems.filter(
    (item) => item.implemented && isVcsDiscoveryItemEnabled(item, enabledVcsPlugins),
  );
  const saveVcsPatch = (patch: {
    readonly enabledVcsPlugins?: Record<string, boolean>;
    readonly defaultVcsPlugin?: VcsDriverKind | null;
    readonly vcsPluginModules?: ReadonlyArray<string>;
  }) => {
    void updateSettings({
      environmentId,
      input: { patch },
    }).then(() => {
      discovery.refresh();
    });
  };

  const handleAddModule = () => {
    const next = addVcsPluginModule(vcsPluginModules, moduleDraft);
    if (next === vcsPluginModules) return;
    saveVcsPatch({ vcsPluginModules: next });
    setModuleDraft("");
  };

  if (vcsItems.length === 0 && items.length === 0) {
    return discovery.error ? (
      <SettingsSection title={props.title} footer={discovery.error}>
        <View className="p-4">
          <Button label={gt`Scan again`} tone="secondary" onPress={discovery.refresh} />
        </View>
      </SettingsSection>
    ) : null;
  }

  return (
    <>
      {vcsItems.length > 0 ? (
        <SettingsSection title={props.vcsTitle}>
          {vcsItems.map((item, index) => {
            const enabled = isVcsDiscoveryItemEnabled(item, enabledVcsPlugins);
            const caps = vcsCapabilitySummaryLabels(item.capabilities, messages);
            const summary = vcsDiscoveryItemSummary(item, enabled, messages);
            const description = caps.length > 0 ? `${summary} · ${caps.join(", ")}` : summary;
            return (
              <SettingsProviderRow
                key={item.kind}
                icon={
                  <SymbolView
                    name="arrow.triangle.branch"
                    size={Platform.OS === "android" ? 18 : 16}
                    tintColorClassName="accent-icon"
                  />
                }
                label={item.label}
                detail={item.source === "external" ? gt`External` : Option.getOrNull(item.version)}
                description={description}
                ready={enabled && item.status === "available"}
                separated={index > 0}
                {...(item.implemented
                  ? {
                      toggle: {
                        accessibilityLabel: gt`Enable ${{ label: item.label }} version control plugin`,
                        value: enabled,
                        disabled,
                        onValueChange: (value) =>
                          saveVcsPatch({
                            enabledVcsPlugins: toggleVcsPluginMap(
                              enabledVcsPlugins,
                              item.kind,
                              value,
                            ),
                          }),
                      },
                    }
                  : {})}
              />
            );
          })}
        </SettingsSection>
      ) : null}

      {enabledVcsItems.length > 0 ? (
        <SettingsSection title={gt`Default version control`}>
          <SettingsChoiceRow
            label={gt`Automatic`}
            description={gt`Use the first enabled version control plugin when initializing repositories.`}
            selected={defaultVcsPlugin === null}
            separated={false}
            disabled={disabled}
            onPress={() => saveVcsPatch({ defaultVcsPlugin: null })}
          />
          {enabledVcsItems.map((item) => (
            <SettingsChoiceRow
              key={`default-vcs:${item.kind}`}
              label={item.label}
              description={
                item.description ?? gt`Use ${{ label: item.label }} for new repositories.`
              }
              selected={defaultVcsPlugin === item.kind}
              separated
              disabled={disabled}
              onPress={() => saveVcsPatch({ defaultVcsPlugin: item.kind })}
            />
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection
        title={gt`External VCS plugins`}
        footer={gt`Modules dropped in plugins/vcs/ inside the server state directory are also discovered automatically.`}
      >
        <View className="gap-3 p-4">
          <ConnectionFormField
            label={gt`Plugin module path`}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={gt`/path/to/my-vcs-plugin.mjs`}
            editable={!disabled}
            value={moduleDraft}
            onChangeText={setModuleDraft}
          />
          <Button
            label={gt`Add module`}
            tone="secondary"
            disabled={disabled || moduleDraft.trim().length === 0}
            onPress={handleAddModule}
          />
          {vcsPluginModules.map((entry) => (
            <View
              key={entry}
              className="flex-row items-center justify-between gap-2 border-t border-border-subtle pt-2"
            >
              <Text className="min-w-0 flex-1 font-mono text-xs text-foreground" numberOfLines={1}>
                {entry}
              </Text>
              <Button
                label={gt`Remove`}
                tone="danger"
                size="compact"
                disabled={disabled}
                onPress={() =>
                  saveVcsPatch({ vcsPluginModules: removeVcsPluginModule(vcsPluginModules, entry) })
                }
              />
            </View>
          ))}
        </View>
      </SettingsSection>

      {items.length > 0 ? (
        <SettingsSection title={props.title}>
          {items.map((item, index) => {
            const definition = sourceControlClients.find(item.kind);
            return (
              <SettingsProviderRow
                key={item.kind}
                icon={
                  <SourceControlIcon
                    icon={definition?.icon ?? null}
                    size={Platform.OS === "android" ? 20 : 18}
                    colorClassName="accent-icon"
                  />
                }
                label={item.label}
                detail={Option.getOrNull(item.version)}
                description={sourceControlProviderSummary(item, messages)}
                ready={sourceControlProviderReady(item)}
                separated={index > 0}
                {...(definition?.credentials || definition?.settings
                  ? {
                      onPress: () =>
                        navigation.navigate("SettingsSourceControlProvider", {
                          environmentId,
                          kind: item.kind,
                        }),
                    }
                  : {})}
                toggle={{
                  accessibilityLabel: gt`Offer ${{ provider: item.label }} when adding or publishing a project`,
                  value: isSourceControlProviderOffered(offered, item.kind),
                  disabled,
                  onValueChange: (value) =>
                    void updateSettings({
                      environmentId,
                      input: { patch: { offeredSourceControlProviders: { [item.kind]: value } } },
                    }),
                }}
              />
            );
          })}
        </SettingsSection>
      ) : null}
    </>
  );
}

export function SourceControlTokenForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly credentials: SourceControlHostCredentials;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { definition, credentials } = props;
  const { environmentId } = props.environment;
  // Translates the GitHub definition's English `tokenAccess`, as the web settings do.
  const tokenAccess =
    definition.kind === "github"
      ? gt`read and write access to pull requests and contents`
      : credentials.tokenAccess;
  const { tokens } = readHostCredentialSettings(
    props.environment.serverConfig.settings,
    definition.kind,
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} token`,
  });
  const defaultHost = definition.publicHost ?? "";
  const [host, setHost] = useState(defaultHost);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const target = host.trim().toLowerCase();
  const saved = hasToken(tokens[target]);
  const savedHosts = Object.entries(tokens)
    .filter(([, value]) => hasToken(value))
    .map(([name]) => name);

  const save = async (token: string) => {
    if (!target) return;
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      // Send the whole map; other tokens' redaction markers preserve their values.
      input: {
        patch: {
          sourceControlHosts: { [definition.kind]: { tokens: { ...tokens, [target]: token } } },
        },
      },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(saveFailure(result, m));
      return;
    }
    setDraft("");
    props.onSaved();
  };
  const locked = props.disabled || saving;
  return (
    <View className="gap-3 p-4">
      <Text className="text-xs leading-relaxed text-foreground-muted">
        {gt`A token saved here is used before ${{ envVar: credentials.tokenEnvVar }} and the ${{ cliName: credentials.cliName }} login, so ${{ provider: definition.label }} works without the ${{ cliLabel: credentials.cliLabel }}. Give it ${{ access: tokenAccess }}.`}
      </Text>
      <ConnectionFormField
        label={gt({ context: "source control host name field" })`Host`}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        placeholder={defaultHost}
        editable={!locked}
        value={host}
        onChangeText={setHost}
      />
      <SecretTextInput
        accessibilityLabel={gt`${{ provider: definition.label }} token`}
        placeholder={
          saved
            ? gt`Saved. Enter a new token to replace it`
            : gt({ context: "access token field" })`Token`
        }
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={(value) => {
          if (value.trim()) void save(value.trim());
        }}
        editable={!locked}
      />
      <Text className="text-xs text-foreground-muted">
        {savedHosts.length === 0
          ? gt`No token saved; the server uses ${{ envVar: credentials.tokenEnvVar }} or the ${{ cliName: credentials.cliName }} login.`
          : gt`Saved for ${{ hosts: savedHosts.join(", ") }}.`}
      </Text>
      {failure ? (
        <Text selectable className="text-xs text-danger-foreground">
          {failure}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {target || defaultHost ? (
          <Button
            label={gt`Create a token`}
            tone="text"
            size="compact"
            onPress={() =>
              void tryOpenExternalUrl(
                credentials.newTokenUrl(target || defaultHost),
                "provider-auth",
              )
            }
          />
        ) : null}
        {saved ? (
          <Button
            label={gt({ context: "verb, removes a saved token" })`Remove`}
            tone="secondary"
            size="compact"
            disabled={locked}
            onPress={() => void save("")}
          />
        ) : null}
        <Button
          label={gt`Save`}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={locked || !target || !draft.trim()}
          onPress={() => void save(draft.trim())}
        />
      </View>
    </View>
  );
}

/** Credentials for a host that names its own fields rather than one token per host. */
export function SourceControlHostFieldsForm(props: {
  readonly environment: SettingsTarget;
  readonly definition: SourceControlDefinition;
  readonly settings: SourceControlHostSettings;
  readonly disabled: boolean;
  readonly onSaved: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const { definition } = props;
  const { environmentId } = props.environment;
  const saved: Readonly<Record<string, unknown>> =
    props.environment.serverConfig.settings.sourceControlHosts[definition.kind] ?? {};
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `save ${definition.label} settings`,
  });
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const fields = sourceControlHostSettingsFields(props.settings);
  const isSet = (key: string) => {
    const value = saved[key];
    return typeof value === "string" ? value.length > 0 : value !== undefined;
  };
  const changed = Object.fromEntries(
    Object.entries(drafts).flatMap(([key, value]) => (value.trim() ? [[key, value.trim()]] : [])),
  );
  const save = async (patch: Record<string, string>) => {
    setSaving(true);
    setFailure(null);
    const result = await updateSettings({
      environmentId,
      input: { patch: { sourceControlHosts: { [definition.kind]: patch } } },
    });
    setSaving(false);
    if (result._tag !== "Success") {
      setFailure(saveFailure(result, m));
      return;
    }
    setDrafts({});
    props.onSaved();
  };
  const locked = props.disabled || saving;
  const submit = () => {
    if (Object.keys(changed).length > 0) void save(changed);
  };
  return (
    <View className="gap-4 p-4">
      {fields.map((field) => (
        <View key={field.key} className="gap-1.5">
          {field.secret ? (
            <>
              <Text className="text-2xs font-t3-bold tracking-[0.8px] text-foreground-muted">
                {field.label.toUpperCase()}
              </Text>
              <SecretTextInput
                accessibilityLabel={field.label}
                placeholder={
                  isSet(field.key) ? gt`Saved. Enter a new value to replace it` : field.label
                }
                value={drafts[field.key] ?? ""}
                onChangeText={(value) => setDrafts({ ...drafts, [field.key]: value })}
                onSubmitEditing={submit}
                editable={!locked}
              />
            </>
          ) : (
            <ConnectionFormField
              label={field.label}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder={
                typeof saved[field.key] === "string" && saved[field.key] !== ""
                  ? String(saved[field.key])
                  : field.placeholder
              }
              editable={!locked}
              value={drafts[field.key] ?? ""}
              onChangeText={(value) => setDrafts({ ...drafts, [field.key]: value })}
              onSubmitEditing={submit}
            />
          )}
          {field.description ? (
            <Text className="text-xs text-foreground-muted">{field.description}</Text>
          ) : null}
        </View>
      ))}
      {failure ? (
        <Text selectable className="text-xs text-danger-foreground">
          {failure}
        </Text>
      ) : null}
      <View className="flex-row flex-wrap justify-end gap-2">
        {fields.some((field) => isSet(field.key)) ? (
          <Button
            label={gt({ context: "verb, removes saved credentials" })`Remove`}
            tone="secondary"
            size="compact"
            disabled={locked}
            onPress={() => void save(Object.fromEntries(fields.map((field) => [field.key, ""])))}
          />
        ) : null}
        <Button
          label={gt`Save`}
          tone="primary"
          size="compact"
          loading={saving}
          disabled={locked || Object.keys(changed).length === 0}
          onPress={submit}
        />
      </View>
    </View>
  );
}
