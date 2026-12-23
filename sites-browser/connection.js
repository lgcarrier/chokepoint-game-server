// Sites serves this as /local/connection.js instead of the Node adapter.
import {MatchTransport} from './bridge.js';
export {createRoomUI} from './room.js';
export const createSocket=()=>new MatchTransport();
