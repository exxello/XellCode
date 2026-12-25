import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(
    Effect.provide(
      Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("delegates vcsHandoff (e.g. Perforce shelf) to the matching VCS plugin", () => {
  const appliedCalls: Array<{ readonly cwd: string; readonly ref: string }> = [];
  const fakePerforceDriver = {
    definition: {
      kind: "perforce",
      label: "Perforce",
      description: "",
      defaultEnabled: true,
      capabilities: {} as never,
      terminology: {} as never,
    },
    handoff: {
      packHandoff: () => Effect.succeed(null),
      applyHandoff: ({
        cwd,
        handoff,
      }: {
        readonly cwd: string;
        readonly handoff: { readonly ref: string; readonly branch?: string | null | undefined };
      }) => {
        appliedCalls.push({ cwd, ref: handoff.ref });
        return Effect.succeed({ worktreePath: cwd, branch: handoff.branch ?? null });
      },
    },
  } as unknown as VcsDriverRegistry.VcsDriverHandle["driver"];
  const fakeHandle: VcsDriverRegistry.VcsDriverHandle = {
    kind: "perforce",
    repository: {
      kind: "perforce",
      rootPath: "/pc2/p4/Game",
      metadataPath: null,
      freshness: {
        source: "live-local",
        observedAt: DateTime.makeUnsafe("2026-10-01T00:00:00.000Z"),
        expiresAt: Option.none(),
      },
    },
    driver: fakePerforceDriver,
  };
  const fakeRegistry = VcsDriverRegistry.VcsDriverRegistry.of({
    listPlugins: () => Effect.succeed([]),
    isEnabled: () => Effect.succeed(true),
    resolveDefaultProvisioningKind: () => Effect.succeed("perforce"),
    detect: () => Effect.succeed(fakeHandle),
    resolve: () => Effect.succeed(fakeHandle),
    get: () => Effect.succeed(fakePerforceDriver),
    metadataDirNames: Effect.succeed([]),
    reloadExternalPlugins: Effect.void,
    invalidateCache: Effect.void,
  });

  return Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const workspace = yield* handoffs.applyVcsHandoff({
      repoRoot: "/pc2/p4/Game",
      vcsHandoff: {
        vcsKind: "perforce",
        ref: "4210",
        branch: "//Game/Main",
        summary: "Perforce shelf CL 4210",
      },
    });

    expect(appliedCalls).toEqual([{ cwd: "/pc2/p4/Game", ref: "4210" }]);
    expect(workspace.worktreePath).toBe("/pc2/p4/Game");
    expect(workspace.branch).toBe("//Game/Main");
  }).pipe(
    Effect.provide(
      HandoffImport.layer.pipe(
        Layer.provide(HandoffGit.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(Layer.succeed(VcsDriverRegistry.VcsDriverRegistry, fakeRegistry)),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-p4-" })),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});
