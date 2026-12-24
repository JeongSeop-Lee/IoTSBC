import { useWindowDimensions } from 'react-native';

/**
 * 화면 너비의 %로 폰트 크기를 계산하되, min/max로 상한·하한을 둔다.
 * 일반 스마트폰(약 360~430px 폭) 범위에서 자연스럽게 비례하고,
 * 그 밖의 극단적인 화면(폴더블/태블릿)에서는 min/max에서 멈춘다.
 */
export function useResponsiveFont(percentOfWidth: number, min: number, max: number) {
    const { width } = useWindowDimensions();
    const size = width * (percentOfWidth / 100);
    return Math.min(Math.max(size, min), max);
}