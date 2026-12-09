import Svg, { Circle, G, Line } from 'react-native-svg';
import { useTheme } from '../theme/ThemeProvider';

type AdinkraPatternProps = {
  opacity?: number;
};

export function AdinkraPattern({ opacity = 0.045 }: AdinkraPatternProps) {
  const { colors } = useTheme();
  const stroke = colors.primary;
  return (
    <Svg
      style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, pointerEvents: 'none' }}
      width="100%"
      height="100%"
    >
      <G opacity={opacity} stroke={stroke} strokeWidth={1.5} fill="none">
        {[0, 1, 2, 3, 4, 5].map((row) =>
          [0, 1, 2, 3, 4].map((column) => {
            const x = 32 + column * 96;
            const y = 36 + row * 96;
            return (
              <G key={`${row}-${column}`} transform={`translate(${x} ${y})`}>
                <Circle r={18} />
                <Circle r={8} />
                <Line x1="-13" y1="-13" x2="13" y2="13" />
                <Line x1="-13" y1="13" x2="13" y2="-13" />
              </G>
            );
          }),
        )}
      </G>
    </Svg>
  );
}
