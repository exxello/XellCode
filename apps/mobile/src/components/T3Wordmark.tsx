import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

const MAIN_X_PATH = "M15 36H29.5L62 92H47.5L15 36Z";
const LOWER_WING_PATH = "M28.75 68.31L36 80.8L29.5 92H15L28.75 68.31Z";
const UPPER_WING_PATH = "M47.5 36H62L48.25 59.69L41 47.2L47.5 36Z";
const C_PATH =
  "M112.74 43.19A28 28 0 1 0 112.74 84.81L103.65 76.26A15.5 15.5 0 1 1 103.65 51.74L112.74 43.19Z";

export function XellEmblem(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
  readonly monochrome?: boolean;
}) {
  const aspectRatio = 47 / 56;
  return (
    <Svg
      accessibilityLabel="XellCode"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15 36 47 56"
    >
      <ThemedPath
        d={MAIN_X_PATH}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      <ThemedPath
        d={LOWER_WING_PATH}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
      {props.monochrome ? (
        <ThemedPath
          d={UPPER_WING_PATH}
          color={props.color}
          colorClassName={props.colorClassName}
          fill="currentColor"
        />
      ) : (
        <Path d={UPPER_WING_PATH} fill="#38BDF8" />
      )}
    </Svg>
  );
}

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 97.74 / 56;
  return (
    <Svg
      accessibilityLabel="XC"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15 36 97.74 56"
    >
      <ThemedPath
        d={`${MAIN_X_PATH} ${LOWER_WING_PATH} ${UPPER_WING_PATH} ${C_PATH}`}
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
