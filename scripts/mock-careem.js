// Runs the local Careem stand-in. Point the bot at it with CAREEM_AUTH_MODE=none and CAREEM_MCP_URL.
import { createCareemMock } from '../src/mock/careemMock.js';

const port = Number(process.env.MOCK_PORT || 8787);
const host = process.env.MOCK_HOST || '127.0.0.1';
const mock = createCareemMock();
const url = await mock.listen(port, host);
console.log(`Careem mock MCP running at ${url}`);
console.log('Restaurants: Pizza Piazza, Shawarma Station (open), Sakura Sushi Lab (closed). Currency: JOD.');
