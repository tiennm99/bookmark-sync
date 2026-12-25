/* encryption-switch with the browsers swapped: Firefox turns encryption on and off and Chromium follows. */
import { switching } from './encryption-switch.js';

export default (h) => switching(h, 'firefox', 'chromium');
