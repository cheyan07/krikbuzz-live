import bcrypt from 'bcryptjs';
import { connect, disconnect } from '../../packages/database/connection.js';
import { User } from '../../packages/database/users.js';
import { signup } from './auth.js';
const { email, name, password } = signup.parse({
  email: process.env.ADMIN_EMAIL,
  name: 'Match admin',
  password: process.env.ADMIN_PASSWORD,
});
if (password.length < 16) throw Error('Use at least 16 characters');
await connect();
try {
  if (await User.exists({ email })) throw Error('Use a new address');
  await User.create({ email, name, hash: await bcrypt.hash(password, 12), role: 'admin' });
} finally {
  await disconnect();
}
