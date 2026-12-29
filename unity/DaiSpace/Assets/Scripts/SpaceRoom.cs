using System;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using GLTFast;
using MoonSharp.Interpreter;
using UnityEngine;
using UnityEngine.AddressableAssets;
using UnityEngine.Networking;

// The first-person room the miner shows in #exp-space.
// Addressables loads the room, glTFast loads a shared model, MoonSharp runs Lua.
public class SpaceRoom : MonoBehaviour
{
    public string roomAddress = "space-room";

    [Serializable]
    class PlanItem
    {
        public string kind;
        public string url;
        public string file;
        public string loader;
        public string animation;
        public float scale = 1f;
        public bool loop;
        public float volume = 1f;
        public string tint;
        public string mechanics;
    }

    [Serializable]
    class PlanBody
    {
        public string title;
        public string scene;
        public string animation;
        public string mechanics;
        public PlanItem[] models;
        public PlanItem[] sounds;
        public PlanItem[] textures;
    }

#if UNITY_WEBGL && !UNITY_EDITOR
    [DllImport("__Internal")]
    static extern void DaiSpace_Install();
#endif

    async void Start()
    {
#if UNITY_WEBGL && !UNITY_EDITOR
        try { DaiSpace_Install(); }
        catch (Exception err) { Debug.LogWarning("space bridge: " + err.Message); }
#endif
        Script.DefaultOptions.DebugPrint = message => Debug.Log(message);
        try
        {
            Script.RunString("print('dai space')");
        }
        catch (Exception err)
        {
            Debug.LogWarning("MoonSharp: " + err.Message);
        }
        await LoadRoom();
    }

    public async Task LoadRoom()
    {
        try
        {
            var handle = Addressables.LoadAssetAsync<GameObject>(roomAddress);
            var prefab = await handle.Task;
            if (prefab != null) Instantiate(prefab, transform);
        }
        catch (Exception err)
        {
            Debug.Log("Addressables room is not built yet: " + err.Message);
        }
    }

    public async Task<bool> LoadModel(string path)
    {
        var gltf = new GltfImport();
        var ok = await gltf.Load(path);
        if (!ok) return false;
        var before = transform.childCount;
        await gltf.InstantiateMainSceneAsync(transform);
        return transform.childCount > before || ok;
    }

    // The page sends this after the preview is accepted.
    public async void ApplyPlan(string json)
    {
        PlanBody plan;
        try { plan = JsonUtility.FromJson<PlanBody>(json); }
        catch (Exception err)
        {
            Debug.LogWarning("scene plan: " + err.Message);
            return;
        }
        if (plan == null) return;
        if (plan.models != null)
        {
            foreach (var item in plan.models) await PlaceModel(item, plan);
        }
        if (plan.textures != null)
        {
            foreach (var item in plan.textures) await PlaceTexture(item);
        }
        if (plan.sounds != null)
        {
            foreach (var item in plan.sounds) await PlaySound(item);
        }
        RunMechanics(plan.title, plan.mechanics);
    }

    async Task PlaceModel(PlanItem item, PlanBody plan)
    {
        if (item == null) return;
        var scale = item.scale > 0f ? item.scale : 1f;
        var clip = string.IsNullOrEmpty(item.animation) ? plan.animation : item.animation;
        if (item.loader == "fbx")
        {
            var marker = new GameObject(string.IsNullOrEmpty(item.file) ? "fbx" : item.file);
            marker.transform.SetParent(transform, false);
            marker.transform.localScale = Vector3.one * scale;
            Debug.Log("FBX waits for the connected Unity scene: " + item.file);
            RunMechanics(item.file, item.mechanics);
            return;
        }
        var key = Stem(item.file);
        if (!string.IsNullOrEmpty(key) && await LoadAddressable(key, scale)) 
        {
            RunMechanics(item.file, item.mechanics);
            return;
        }
        if (string.IsNullOrEmpty(item.url)) return;
        try
        {
            var before = transform.childCount;
            var ok = await LoadModel(item.url);
            if (!ok) return;
            for (var i = before; i < transform.childCount; i++)
            {
                var child = transform.GetChild(i);
                child.localScale *= scale;
                var anim = child.GetComponentInChildren<Animation>();
                if (anim != null && !string.IsNullOrEmpty(clip)) anim.Play(clip);
            }
            RunMechanics(item.file, string.IsNullOrEmpty(item.mechanics) ? plan.mechanics : item.mechanics);
        }
        catch (Exception err)
        {
            Debug.LogWarning("glTFast: " + err.Message);
        }
    }

    async Task<bool> LoadAddressable(string key, float scale)
    {
        try
        {
            var handle = Addressables.LoadAssetAsync<GameObject>(key);
            var prefab = await handle.Task;
            if (prefab == null) return false;
            var made = Instantiate(prefab, transform);
            made.transform.localScale *= scale;
            return true;
        }
        catch (Exception err)
        {
            Debug.Log("Addressables " + key + ": " + err.Message);
            return false;
        }
    }

    async Task PlaceTexture(PlanItem item)
    {
        if (item == null || string.IsNullOrEmpty(item.url)) return;
        using (var req = UnityWebRequestTexture.GetTexture(item.url))
        {
            await req.SendWebRequest();
            if (req.result != UnityWebRequest.Result.Success) return;
            var tex = DownloadHandlerTexture.GetContent(req);
            var quad = GameObject.CreatePrimitive(PrimitiveType.Quad);
            quad.name = string.IsNullOrEmpty(item.file) ? "texture" : item.file;
            quad.transform.SetParent(transform, false);
            var shader = Shader.Find("Unlit/Texture");
            var mat = shader != null ? new Material(shader) : new Material(Shader.Find("Sprites/Default"));
            mat.mainTexture = tex;
            if (!string.IsNullOrEmpty(item.tint) && ColorUtility.TryParseHtmlString(item.tint, out var color))
                mat.color = color;
            var renderer = quad.GetComponent<Renderer>();
            if (renderer != null) renderer.material = mat;
            foreach (var existing in GetComponentsInChildren<Renderer>())
            {
                if (existing == null || existing.gameObject == quad) continue;
                if (existing.material != null && existing.material.mainTexture == null)
                    existing.material.mainTexture = tex;
            }
        }
    }

    async Task PlaySound(PlanItem item)
    {
        if (item == null || string.IsNullOrEmpty(item.url)) return;
        var kind = AudioType.UNKNOWN;
        var lower = (item.file ?? item.url).ToLowerInvariant();
        if (lower.EndsWith(".mp3")) kind = AudioType.MPEG;
        else if (lower.EndsWith(".ogg")) kind = AudioType.OGGVORBIS;
        else if (lower.EndsWith(".wav")) kind = AudioType.WAV;
        using (var req = UnityWebRequestMultimedia.GetAudioClip(item.url, kind))
        {
            await req.SendWebRequest();
            if (req.result != UnityWebRequest.Result.Success) return;
            var clip = DownloadHandlerAudioClip.GetContent(req);
            var source = gameObject.AddComponent<AudioSource>();
            source.clip = clip;
            source.loop = item.loop;
            source.volume = item.volume < 0f ? 1f : item.volume;
            source.Play();
        }
    }

    static string Stem(string file)
    {
        var name = file ?? "";
        var slash = Math.Max(name.LastIndexOf('/'), name.LastIndexOf('\\'));
        if (slash >= 0) name = name.Substring(slash + 1);
        var dot = name.LastIndexOf('.');
        if (dot > 0) name = name.Substring(0, dot);
        return name;
    }

    void RunMechanics(string label, string text)
    {
        var verb = "idle";
        var low = (text ?? "").ToLowerInvariant();
        if (low.Contains("fly")) verb = "fly";
        else if (low.Contains("walk")) verb = "walk";
        else if (low.Contains("bounce")) verb = "bounce";
        else if (low.Contains("play")) verb = "play";
        else if (low.Contains("place")) verb = "place";
        var name = "";
        foreach (var ch in (label ?? "thing"))
        {
            if (char.IsLetterOrDigit(ch) || ch == ' ') name += ch;
        }
        name = name.Trim();
        if (name.Length == 0) name = "thing";
        if (name.Length > 40) name = name.Substring(0, 40);
        try
        {
            Script.RunString("print('" + name.Replace("'", "") + " " + verb + "')");
        }
        catch (Exception err)
        {
            Debug.LogWarning("MoonSharp: " + err.Message);
        }
    }
}
