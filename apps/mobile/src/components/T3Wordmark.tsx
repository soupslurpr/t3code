import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedPath = withUniwind(Path);

export function T3Wordmark(props: {
  readonly height: number;
  readonly color?: ColorValue;
  readonly colorClassName?: string;
}) {
  const aspectRatio = 94.3941 / 56.96;
  return (
    <Svg
      accessibilityLabel="S9"
      height={props.height}
      width={props.height * aspectRatio}
      viewBox="15.5309 37 94.3941 56.96"
    >
      <ThemedPath
        d="M55.8 49.6C52.1 46.8 46.6 45.2 39.8 45.2C32.5 45.2 28.4 47.6 28.4 51.3C28.4 55.0 32.0 56.8 41.0 58.6L44.2 59.3C54.6 61.5 60.0 66.2 60.0 75.0C60.0 86.2 51.2 93.96 37.0 93.96C27.4 93.96 20.0 91.2 15.6 86.5L21.5 77.5C25.3 81.2 30.6 83.4 37.3 83.4C44.4 83.4 48.1 80.5 48.1 76.1C48.1 72.1 44.8 70.1 36.2 68.3L33.0 67.6C22.4 65.4 17.0 60.8 17.0 52.4C17.0 42.2 25.5 37.0 39.0 37.0C47.4 37.0 53.9 39.2 58.5 43.2ZM68.6 88.8L73.7 79.7C76.9 82.1 80.8 83.5 85.4 83.5C92.5 83.5 96.9 79.0 98.1 70.2C95.0 73.1 90.4 74.8 84.8 74.8C73.2 74.8 65.8 67.2 65.8 56.0C65.8 44.5 74.4 37.0 86.8 37.0C101.3 37.0 109.7 46.8 109.7 64.0C109.7 83.2 100.5 93.96 85.7 93.96C78.5 93.96 72.6 92.0 68.6 88.8ZM86.8 46.5C80.8 46.5 77.2 50.1 77.2 55.8C77.2 61.5 80.8 65.1 86.8 65.1C92.9 65.1 96.6 61.5 96.6 55.8C96.6 50.1 92.9 46.5 86.8 46.5Z"
        color={props.color}
        colorClassName={props.colorClassName}
        fill="currentColor"
      />
    </Svg>
  );
}
