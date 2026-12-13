import { domAnimation, domMax } from 'motion/react';

// Async-only feature bundle: extends domAnimation with layout projection so
// layoutId pills and layout-aware toast stacks animate smoothly without
// pulling gesture drag code or bloating the synchronous first-screen bundle.
export const motionFeatures = {
  ...domAnimation,
  layout: domMax.layout,
};

export { domAnimation };
export default motionFeatures;
