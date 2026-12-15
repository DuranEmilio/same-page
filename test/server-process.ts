// The server with the mutation of the tests, in a process of its own, for the tests that
// kill it.
import { SQL } from "bun";
import { start } from "../src/main.ts";
import { testing } from "./helpers.ts";

const sql = new SQL(process.env.DATABASE_URL!, { max: 5 });
const app = await start({ sql, port: 0, mutators: testing });
console.log(`same-page is listening on ${app.server.url}`);
