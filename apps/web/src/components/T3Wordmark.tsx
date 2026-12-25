import type { SVGProps } from "react";

const MAIN_X_PATH = "M15 36H29.5L62 92H47.5L15 36Z";
const LOWER_WING_PATH = "M28.75 68.31L36 80.8L29.5 92H15L28.75 68.31Z";
const UPPER_WING_PATH = "M47.5 36H62L48.25 59.69L41 47.2L47.5 36Z";
const C_PATH =
  "M112.74 43.19A28 28 0 1 0 112.74 84.81L103.65 76.26A15.5 15.5 0 1 1 103.65 51.74L112.74 43.19Z";

export function XellEmblem({
  monochrome = false,
  ...props
}: SVGProps<SVGSVGElement> & { readonly monochrome?: boolean }) {
  return (
    <svg {...props} viewBox="15 36 47 56" xmlns="http://www.w3.org/2000/svg">
      <path d={MAIN_X_PATH} fill="currentColor" />
      <path d={LOWER_WING_PATH} fill="currentColor" />
      <path d={UPPER_WING_PATH} fill={monochrome ? "currentColor" : "#38BDF8"} />
    </svg>
  );
}

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="15 36 97.74 56" xmlns="http://www.w3.org/2000/svg">
      <path d={MAIN_X_PATH} fill="currentColor" />
      <path d={LOWER_WING_PATH} fill="currentColor" />
      <path d={UPPER_WING_PATH} fill="currentColor" />
      <path d={C_PATH} fill="currentColor" />
    </svg>
  );
}
