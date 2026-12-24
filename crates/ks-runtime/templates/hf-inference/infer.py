"""Text generation with conservative loading defaults."""
import argparse

from transformers import AutoModelForCausalLM, AutoTokenizer


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--model", default="distilgpt2")
    p.add_argument("--revision", default="main")
    p.add_argument("--prompt", default="Notebooks are")
    p.add_argument("--max-new-tokens", type=int, default=40)
    args = p.parse_args()

    tok = AutoTokenizer.from_pretrained(args.model, revision=args.revision, trust_remote_code=False)
    model = AutoModelForCausalLM.from_pretrained(
        args.model, revision=args.revision, trust_remote_code=False, use_safetensors=True
    )
    ids = tok(args.prompt, return_tensors="pt")
    out = model.generate(**ids, max_new_tokens=args.max_new_tokens, do_sample=False)
    print(tok.decode(out[0], skip_special_tokens=True))


if __name__ == "__main__":
    main()
