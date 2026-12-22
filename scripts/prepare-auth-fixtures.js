import { execFileSync } from 'node:child_process';

execFileSync('bash', ['scripts/prepare-commerce-db.sh'], { stdio: 'inherit' });
