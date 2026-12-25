import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  FEEDBACK_OFF_MESSAGE,
  FeedbackInput,
  FeedbackOffError,
} from "../feedback/FeedbackReport.ts";
import { authLocationFlags, projectLocationFlags } from "./config.ts";
import { jsonFlag, reportThreadErrors, ThreadToolFailedError } from "./thread.ts";

class FeedbackListError extends Schema.TaggedError<FeedbackListError>()("FeedbackListError", {
  cause: Schema.Defect(),
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return "Could not list this machine's feedback reports.";
  }
}

const feedbackListCommand = Command.make("list", { ...authLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("List recent feedback reports saved on this machine, newest first."),
  Command.withHandler(
    Effect.fn("cli.feedback.list")(function* () {
      const error = new FeedbackOffError({});
      yield* Console.error(error.message);
      return yield* new FeedbackListError({ cause: error });
    }),
  ),
);

export const feedbackCommand = Command.make("feedback", {
  ...projectLocationFlags,
  kind: Flag.Literals("kind", FeedbackInput.fields.kind.literals).pipe(
    Flag.withDescription("What went wrong."),
  ),
  subject: Flag.String("subject").pipe(
    Flag.withDescription("The tool name, command, or `general`."),
  ),
  expected: Flag.String("expected").pipe(Flag.withDescription("What you expected.")),
  actual: Flag.String("actual").pipe(Flag.withDescription("What happened instead.")),
  workaround: Flag.String("workaround").pipe(
    Flag.withDescription("What you did instead."),
    Flag.withDefault(""),
  ),
}).pipe(
  Command.withDescription("Agent feedback uploads are disabled in XellCode."),
  Command.withHandler(() =>
    Effect.fail(
      new ThreadToolFailedError({ tool: "t3_feedback", detail: FEEDBACK_OFF_MESSAGE }),
    ).pipe(reportThreadErrors),
  ),
  Command.withSubcommands([feedbackListCommand]),
);
