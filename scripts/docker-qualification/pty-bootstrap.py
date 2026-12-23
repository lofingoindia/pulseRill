import os, pty, sys, time, select
# Drives an interactive command through a real pseudo-terminal, answering prompts.
cmd, answers = sys.argv[1], sys.argv[2:]
prompts = [b"Operator username:", b"Permanent password", b"Confirm password"]
pid, fd = pty.fork()
if pid == 0:
    os.execvp("sh", ["sh", "-c", cmd])
out, step, deadline = b"", 0, time.time() + 180
while time.time() < deadline:
    r, _, _ = select.select([fd], [], [], 1)
    if r:
        try: chunk = os.read(fd, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
        if step < len(prompts) and prompts[step] in out.split(b"\n")[-1] + out[-200:]:
            time.sleep(0.3); os.write(fd, answers[step].encode() + b"\r"); step += 1
_, status = os.waitpid(pid, 0)
text = out.decode(errors="replace")
for secret in answers[1:]: text = text.replace(secret, "<redacted>")
print(text.strip()); print("exit:", os.waitstatus_to_exitcode(status))
