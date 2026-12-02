import { useMemo } from 'react';
import * as THREE from 'three';
import {
  resolveHousing,
  type ElectrodeWithHousing,
} from '../lib/housingLibrary';
import {
  LEAD_WIRE_LENGTH_MM,
  LEAD_WIRE_RADIUS_MM,
  electrodeSpecForTube,
  type ElectrodeLayout,
} from './electrode-geom';
import { TUBE_RADIAL_SEGMENTS } from './tube-geom';

/**
 * Electrode renders one tube termination at real size: a clear glass
 * jacket with a metal shell inside it and two lead wires leaving through
 * the pinch at the far end. Dimensions come from `electrodeSpecForTube`
 * (EGL's published table); where the electrode sits and which way it
 * points comes from `electrodeLayout` — both in `electrode-geom.ts`, which
 * is where the reasoning lives.
 *
 * On an end marked double-back the layout also carries `foldPath`: the
 * glass that folds back behind the tube end to reach the electrode. It is
 * drawn dark, like block-out paint, because that is what it is on a
 * finished sign — a return leg nobody is meant to see lit.
 *
 * The electrode group is anchored at `layout.origin` and rotated so its
 * local +Y runs along `layout.axis`; every part below is laid out along +Y
 * from there.
 *
 * Tier 3 #62 — the porcelain housing, when the electrode has one, is a
 * collar around the wire end of the jacket (where a real housing grips it).
 */
const TAPER_MM = 4;
const PINCH_MM = 5;
const HOUSING_HEIGHT_MM = 30;

export default function Electrode({
  electrode,
  layout,
  tubeDiameterMM,
}: {
  electrode: ElectrodeWithHousing;
  layout: ElectrodeLayout;
  tubeDiameterMM: number;
}) {
  const spec = electrodeSpecForTube(tubeDiameterMM);
  const tubeRadius = tubeDiameterMM / 2;
  const glassRadius = spec.glassDiameterMM / 2;
  const glassLength = spec.glassLengthMM;
  const shellRadius = Math.min(spec.shellDiameterMM / 2, glassRadius * 0.8);
  const shellLength = spec.shellLengthMM;

  const quaternion = useMemo(
    () =>
      new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(...layout.axis).normalize(),
      ),
    [layout.axis],
  );

  const foldGeometry = useMemo(() => {
    if (layout.foldPath.length < 2) return null;
    const curve = new THREE.CatmullRomCurve3(
      layout.foldPath.map((p) => new THREE.Vector3(p[0], p[1], p[2])),
      false,
      'centripetal',
    );
    return new THREE.TubeGeometry(curve, 32, tubeRadius, TUBE_RADIAL_SEGMENTS, false);
  }, [layout.foldPath, tubeRadius]);

  const housing = resolveHousing(electrode.housing_type, electrode.bore_diameter_mm);
  const housingRadius = housing.boreMM > 0 ? Math.max(housing.boreMM / 2, glassRadius * 1.15) : 0;

  // Along +Y: taper (tube radius → jacket radius), jacket, pinch, wires.
  const jacketStart = TAPER_MM;
  const jacketEnd = jacketStart + glassLength;
  const shellCentre = jacketStart + glassLength * 0.5;
  const wireStart = shellCentre + shellLength / 2;
  const wireEnd = jacketEnd + PINCH_MM + LEAD_WIRE_LENGTH_MM;
  const wireLength = wireEnd - wireStart;
  const wireOffset = shellRadius * 0.45;

  const glass = (
    <meshStandardMaterial
      color="#cfe3ea"
      roughness={0.08}
      metalness={0.0}
      transparent
      opacity={0.32}
      depthWrite={false}
    />
  );

  return (
    <>
      {foldGeometry && (
        <mesh geometry={foldGeometry}>
          <meshStandardMaterial color="#1a1a1a" roughness={0.7} metalness={0.0} emissive="#000000" />
        </mesh>
      )}
      <group position={layout.origin} quaternion={quaternion}>
        <mesh position={[0, TAPER_MM / 2, 0]}>
          <cylinderGeometry args={[glassRadius, tubeRadius, TAPER_MM, 16]} />
          {glass}
        </mesh>
        <mesh position={[0, jacketStart + glassLength / 2, 0]}>
          <cylinderGeometry args={[glassRadius, glassRadius, glassLength, 16]} />
          {glass}
        </mesh>
        <mesh position={[0, jacketEnd + PINCH_MM / 2, 0]}>
          <cylinderGeometry args={[glassRadius * 0.45, glassRadius, PINCH_MM, 16]} />
          {glass}
        </mesh>
        <mesh position={[0, shellCentre, 0]}>
          <cylinderGeometry args={[shellRadius, shellRadius, shellLength, 16]} />
          <meshStandardMaterial color="#8d8f92" roughness={0.35} metalness={0.85} />
        </mesh>
        {[-1, 1].map((side) => (
          <mesh key={side} position={[side * wireOffset, wireStart + wireLength / 2, 0]}>
            <cylinderGeometry args={[LEAD_WIRE_RADIUS_MM, LEAD_WIRE_RADIUS_MM, wireLength, 6]} />
            <meshStandardMaterial color="#b9b2a3" roughness={0.4} metalness={0.9} />
          </mesh>
        ))}
        {housingRadius > 0 && (
          <mesh position={[0, jacketEnd + PINCH_MM - HOUSING_HEIGHT_MM / 2, 0]}>
            <cylinderGeometry args={[housingRadius, housingRadius, HOUSING_HEIGHT_MM, 16, 1, true]} />
            <meshStandardMaterial color="#666666" roughness={0.4} metalness={0.6} side={THREE.DoubleSide} />
          </mesh>
        )}
      </group>
    </>
  );
}
