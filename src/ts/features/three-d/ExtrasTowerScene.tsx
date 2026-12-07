import { Canvas } from "@react-three/fiber";
import { Quaternion, Vector3 } from "three";
import { SectorTower } from "./CellTowers";

const LEVELS = 8;
const LEVEL_HEIGHT = 1.25;
const UP = new Vector3(0, 1, 0);

const latticePoint = (level: number, corner: number) => {
  const angle = (corner * Math.PI * 2) / 3;
  const radius = 1.65 - (level / LEVELS) * 1.27;
  return new Vector3(radius * Math.cos(angle), level * LEVEL_HEIGHT, radius * Math.sin(angle));
};

const latticeBars = Array.from({ length: LEVELS }, (_, level) =>
  Array.from({ length: 3 }, (_, corner) => {
    const base = latticePoint(level, corner);
    const nextBase = latticePoint(level, corner + 1);
    const top = latticePoint(level + 1, corner);
    const nextTop = latticePoint(level + 1, corner + 1);
    return [
      { start: base, end: top, radius: 0.075 },
      { start: base, end: nextBase, radius: 0.055 },
      { start: base, end: nextTop, radius: 0.045 },
      { start: nextBase, end: top, radius: 0.045 },
    ].map(({ start, end, radius }, index) => {
      const direction = end.clone().sub(start);
      return {
        id: `${level}-${corner}-${index}`,
        position: start.clone().lerp(end, 0.5),
        rotation: new Quaternion().setFromUnitVectors(UP, direction.clone().normalize()),
        length: direction.length(),
        radius,
        color: Math.floor(level / 2) % 2 === 0 ? "#d83a2d" : "#f5f2ea",
      };
    });
  }).flat(),
).flat();

function RadioTower() {
  return (
    <group>
      {latticeBars.map(({ id, position, rotation, length, radius, color }) => (
        <mesh key={id} position={position} quaternion={rotation}>
          <cylinderGeometry args={[radius, radius, length, 6]} />
          <meshStandardMaterial color={color} />
        </mesh>
      ))}
      {[5.4, 7.6].map((height) => (
        <group key={height} position={[0.72, height, 0.36]} rotation={[0, 0.3, 0]}>
          <mesh rotation={[Math.PI / 2, 0, 0]}>
            <cylinderGeometry args={[0.55, 0.4, 0.22, 20]} />
            <meshStandardMaterial color="#f4eee1" />
          </mesh>
        </group>
      ))}
      <mesh position={[0, 10.5, 0]}>
        <cylinderGeometry args={[0.04, 0.09, 1.3, 8]} />
        <meshStandardMaterial color="#dd4938" />
      </mesh>
    </group>
  );
}

export default function ExtrasTowerScene({ isCellTower }: { isCellTower: boolean }) {
  return (
    <Canvas
      orthographic
      dpr={[1, 1.5]}
      frameloop="demand"
      camera={{ position: [7, 7, 20], zoom: 27.5 }}
    >
      <ambientLight intensity={1.6} />
      <directionalLight position={[4, 9, 6]} intensity={2.4} />
      <group position={[0, -5.5, 0]}>
        {isCellTower ? <SectorTower /> : <RadioTower />}
      </group>
    </Canvas>
  );
}
