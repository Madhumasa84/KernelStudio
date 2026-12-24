# Hugging Face inference (optional, separate from the IDE)

Runs a small text-generation model. Inference is entirely optional: the IDE
never loads models itself.

Safety defaults used here:

* `trust_remote_code=False`: repositories that need custom code are refused
  until you have read that code and opted in yourself.
* `use_safetensors=True`: weights load from safetensors files, not pickles.

```bash
pip install transformers safetensors torch
python infer.py --model distilgpt2 --prompt "Notebooks are"
```

Gated models need you to accept the licence on the model page and sign in
with `huggingface-cli login` (or an `HF_TOKEN` secret). The model manager
panel explains which models are gated.
